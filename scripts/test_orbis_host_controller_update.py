import copy
from contextlib import contextmanager
import importlib.util
import io
import json
import os
import stat
import tarfile
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


spec = importlib.util.spec_from_file_location('controller_update_test', Path(__file__).with_name('orbis-host-controller-update.py'))
C = importlib.util.module_from_spec(spec)
spec.loader.exec_module(C)


class ControllerUpdateTests(unittest.TestCase):
    def setUp(self):
        self.root = Path('/fixture/install')
        host = C.D.load('orbis-host.py', 'controller_update_fixture_host')
        manager = SimpleNamespace(host=host, authority=host.AUTHORITY, root=self.root, context='fixture')
        self.runtime = C.D.DockerRestoreRuntime(manager)
        self.runtime.reader = mock.Mock()
        self.runtime.reader._object.return_value = {'ID': 'fixture-daemon'}
        self.runtime.observed_proxy_static_digest = mock.Mock(return_value='a' * 64)
        self.runtime.image = mock.Mock(return_value={'Config': {}})
        self.updater = C.ControllerUpdate.__new__(C.ControllerUpdate)
        self.updater.runtime = self.runtime
        self.updater.root = self.root
        self.updater.verify_source_bootstrap = mock.Mock()
        self.updater.context = "fixture"
        self.updater.P = self.runtime.P
        self.updater.key = "a" * 64
        self.updater.target = {"image": "ghcr.io/twentylines/orbis", "digest": "sha256:" + "2" * 64}
        self.calls = []
        self.objects = {}
        def raw(number, name, running=False):
            value = {'Id': str(number) * 64, 'Name': '/' + name, 'Image': 'sha256:' + str(number) * 64,
                     'Config': {'Image': 'sha256:' + str(number) * 64, 'Env': [], 'Labels': {}},
                     'HostConfig': {'NetworkMode': 'managed', 'Binds': [], 'RestartPolicy': {'Name': 'no', 'MaximumRetryCount': 0}},
                     'Mounts': [], 'State': {'Running': running, 'Status': 'running' if running else 'exited',
                        'StartedAt': '2026-11-04T00:00:00Z', 'Health': {'Status': 'healthy'}},
                     'NetworkSettings': {'Networks': {'managed': {'NetworkID': 'f' * 64}}}}
            self.objects[value['Id']] = value
            return value
        source = raw(1, 'runtipi')
        candidate = raw(2, 'candidate')
        proxy = raw(3, 'runtipi-reverse-proxy', True)
        proxy['Mounts'] = [{'Type': 'bind', 'Source': str(self.root / 'traefik'), 'Destination': '/etc/traefik', 'RW': True},
                           {'Type': 'bind', 'Source': str(self.root / 'traefik/shared'), 'Destination': '/shared', 'RW': True}]
        peers = {name: raw(number, name) for name, number in [('runtipi-db', 4), ('runtipi-queue', 5)]}
        self.runtime.inspect = lambda identifier: copy.deepcopy(self.objects[identifier])
        def change(arguments):
            self.calls.append(arguments)
            command, identifier = arguments[0], arguments[-1] if arguments[0] == 'update' else arguments[1]
            item = self.objects[identifier]
            if command == 'rename': item['Name'] = '/' + arguments[2]
            elif command == 'start': item['State'].update(Running=True, Status='running')
            elif command == 'stop': item['State'].update(Running=False, Status='exited')
            elif command == 'rm': del self.objects[identifier]
            elif command != 'update': raise AssertionError(arguments)
        self.runtime.change = change
        self.record = {'daemonId': 'fixture-daemon', 'source': copy.deepcopy(source), 'sourceDefinition': self.runtime.definition(source),
                       'candidateId': candidate['Id'], 'candidateDefinition': self.runtime.definition(candidate),
                       'targetImageId': candidate['Image'], 'body': {**candidate['Config'], 'HostConfig': candidate['HostConfig'],
                            'NetworkingConfig': {'EndpointsConfig': {'managed': {}}}},
                       'proxy': copy.deepcopy(proxy), 'proxyDefinition': self.runtime.definition(proxy),
                       'proxyPolicy': self.runtime.controller_proxy_policy(proxy), 'peers': copy.deepcopy(peers),
                       'peerDefinitions': {name: self.runtime.definition(item) for name, item in peers.items()},
                       'originalName': 'original', 'candidateName': 'candidate', 'failedName': 'failed', 'nonce': 'b' * 64}
        self.updater.read = lambda: copy.deepcopy(self.record)
        self.updater.save = lambda record: self.record.update(copy.deepcopy(record))

    def test_optional_reset_without_enrollment_preserves_legacy_mounts(self):
        body = copy.deepcopy(self.record['body'])
        before = copy.deepcopy(body)
        with mock.patch.object(self.updater, 'optional_reset_enrollment', return_value=None), \
                mock.patch.object(C.RESET, 'require_docker_isolation') as isolation:
            self.assertEqual(self.updater.reset_candidate_body(self.record, body), before)
            self.updater.require_reset_mount(self.record)
        self.assertIsNone(self.record['controllerResetMount']['binding'])
        isolation.assert_not_called()
        self.assertEqual(self.record['source']['Mounts'], [])

    def test_adopted_proxy_candidate_is_read_only_and_checks_aliases(self):
        adoption = C.D.load('orbis-proxy-adoption.py', 'candidate_proxy_test')
        identity = SimpleNamespace(adoption_selected=lambda root: True, adoption_module=lambda: adoption)
        config = str(self.root / 'traefik')
        execution = str(adoption.execution_path(self.root))
        for structured in (False, True):
            with self.subTest(structured=structured):
                host = {'Mounts': [{'Type': 'bind', 'Source': config, 'Target': '/data/traefik'}]} if structured else {'Binds': [config + ':/data/traefik:rw,rprivate']}
                body = {'HostConfig': host}
                with mock.patch.object(C.D, 'load', return_value=identity), mock.patch.object(adoption, 'require_aliases') as aliases:
                    self.updater.proxy_candidate_body(body, transform=True)
                    self.updater.proxy_candidate_body(body, transform=False)
                    self.assertFalse(aliases.call_args.args[1][0]['Mounts'][0]['RW'])
                    self.assertEqual(host['Mounts'][0]['ReadOnly'] if structured else host['Binds'][0], True if structured else execution + ':/data/traefik:rprivate,ro')
                    bad = copy.deepcopy(body)
                    bad['HostConfig'].setdefault('Binds', []).append('/other:/data/traefik/nested:rw')
                    with self.assertRaisesRegex(ValueError, 'overlaps'):
                        self.updater.proxy_candidate_body(bad, transform=False)
                    bad = copy.deepcopy(body)
                    if structured: bad['HostConfig']['Mounts'][0]['ReadOnly'] = False
                    else: bad['HostConfig']['Binds'][0] = execution + ':/data/traefik:rw'
                    with self.assertRaisesRegex(ValueError, 'read-only'):
                        self.updater.proxy_candidate_body(bad, transform=False)

    def test_legacy_proxy_candidate_is_unchanged(self):
        body = {'HostConfig': {'Binds': ['/legacy:/data/traefik:rw']}}
        before = copy.deepcopy(body)
        with mock.patch.object(C.D, 'load', return_value=SimpleNamespace(adoption_selected=lambda root: False)):
            self.assertEqual(self.updater.proxy_candidate_body(body, transform=True), before)

    def test_adopted_proxy_rejects_writable_source_alias(self):
        adoption = C.D.load('orbis-proxy-adoption.py', 'candidate_alias_test')
        identity = SimpleNamespace(adoption_selected=lambda root: True, adoption_module=lambda: adoption)
        body = {'HostConfig': {'Binds': [str(self.root / 'traefik') + ':/data/traefik:rw',
                                         str(self.root) + ':/other:rw']}}
        with mock.patch.object(C.D, 'load', return_value=identity):
            with self.assertRaises(ValueError):
                self.updater.proxy_candidate_body(body, transform=True)
        self.assertTrue(body['HostConfig']['Binds'][0].endswith(':rw'))

    def test_optional_reset_reads_verified_external_v4_binding_only(self):
        binding = {'schema': C.RESET.SCHEMA_V4, 'path': '/verified/external/data'}
        @contextmanager
        def directory(path): yield 123
        with mock.patch.object(C.RESET, '_control_descriptor', side_effect=directory), \
                mock.patch.object(C.os, 'stat'), \
                mock.patch.object(C.D.APPS, 'digest_daemon', return_value='hashed-daemon'), \
                mock.patch.object(C.RESET, 'read_external_enrollment', return_value=binding) as read, \
                mock.patch.object(C.RESET, 'verify') as verify, \
                mock.patch.object(C.RESET, 'require_no_enrollment_aliases') as aliases:
            self.assertEqual(self.updater.optional_reset_enrollment(self.record['source']), binding)
        read.assert_called_once_with(self.root, 'hashed-daemon', 'fixture')
        verify.assert_called_once_with(self.root, binding, daemon='hashed-daemon', context='fixture')
        aliases.assert_called_once_with(self.root, [], binding)

    def test_existing_external_reset_mount_keeps_its_verified_enrollment_version(self):
        @contextmanager
        def directory(path): yield 123
        for schema in (C.RESET.SCHEMA_V2, C.RESET.SCHEMA_V3, C.RESET.SCHEMA_V4):
            with self.subTest(schema=schema):
                binding = {'schema': schema, 'path': str(C.RESET.external_directory(self.root))}
                source = copy.deepcopy(self.record['source'])
                source['Mounts'] = [{'Type': 'bind', 'Source': binding['path'],
                    'Destination': C.RESET.TARGET, 'RW': True, 'Propagation': 'rprivate'}]
                before = copy.deepcopy(source)
                with mock.patch.object(C.RESET, '_control_descriptor', side_effect=directory), \
                        mock.patch.object(C.os, 'stat'), \
                        mock.patch.object(C.D.APPS, 'digest_daemon', return_value='hashed-daemon'), \
                        mock.patch.object(C.RESET, 'read_external_enrollment', return_value=binding), \
                        mock.patch.object(C.RESET, 'verify') as verify, \
                        mock.patch.object(C.RESET, 'require_runtime', wraps=C.RESET.require_runtime) as runtime:
                    self.assertEqual(self.updater.optional_reset_enrollment(source), binding)
                verify.assert_called_once_with(self.root, binding, daemon='hashed-daemon', context='fixture')
                runtime.assert_called_once_with(self.root, source['Mounts'], binding)
                self.assertEqual(source, before)
        self.assertFalse(self.calls)

    def test_older_enrollment_cannot_add_a_new_reset_mount(self):
        @contextmanager
        def directory(path): yield 123
        for schema in (C.RESET.SCHEMA_V2, C.RESET.SCHEMA_V3):
            with self.subTest(schema=schema), \
                    mock.patch.object(C.RESET, '_control_descriptor', side_effect=directory), \
                    mock.patch.object(C.os, 'stat'), \
                    mock.patch.object(C.D.APPS, 'digest_daemon', return_value='hashed-daemon'), \
                    mock.patch.object(C.RESET, 'read_external_enrollment', return_value={'schema': schema}), \
                    mock.patch.object(C.RESET, 'verify') as verify:
                with self.assertRaisesRegex(ValueError, 'requires reviewed v4'):
                    self.updater.optional_reset_enrollment(self.record['source'])
                verify.assert_not_called()
        self.assertFalse(self.calls)

    def test_existing_older_reset_mount_still_rejects_unsafe_mounts(self):
        @contextmanager
        def directory(path): yield 123
        binding = {'schema': C.RESET.SCHEMA_V3, 'path': str(C.RESET.external_directory(self.root))}
        valid = {'Type': 'bind', 'Source': binding['path'], 'Destination': C.RESET.TARGET,
                 'RW': True, 'Propagation': 'rprivate'}
        cases = [[{**valid, 'Source': '/unverified'}], [{**valid, 'Type': 'volume'}], [{**valid, 'RW': False}],
                 [{**valid, 'Propagation': 'rshared'}], [valid, valid],
                 [{**valid, 'Destination': C.RESET.TARGET + '/nested'}],
                 [valid, {**valid, 'Destination': C.RESET.TARGET + '/nested'}],
                 [valid, {'Type': 'bind', 'Source': str(Path(binding['path']).parent),
                          'Destination': '/unreviewed', 'RW': True}]]
        for mounts in cases:
            source = {**self.record['source'], 'Mounts': mounts}
            with self.subTest(mounts=mounts), \
                    mock.patch.object(C.RESET, '_control_descriptor', side_effect=directory), \
                    mock.patch.object(C.os, 'stat'), \
                    mock.patch.object(C.D.APPS, 'digest_daemon', return_value='hashed-daemon'), \
                    mock.patch.object(C.RESET, 'read_external_enrollment', return_value=binding), \
                    mock.patch.object(C.RESET, 'verify'):
                with self.assertRaises(C.RESET.ResetAuthorityError):
                    self.updater.optional_reset_enrollment(source)
        self.assertFalse(self.calls)

    def test_existing_v3_mount_is_preserved_in_candidate_and_rollback_intent(self):
        binding = {'schema': C.RESET.SCHEMA_V3, 'path': str(C.RESET.external_directory(self.root))}
        source = self.record['source']
        source['Mounts'] = [{'Type': 'bind', 'Source': binding['path'],
            'Destination': C.RESET.TARGET, 'RW': True, 'Propagation': 'rprivate'}]
        source['HostConfig']['Binds'] = [binding['path'] + ':' + C.RESET.TARGET + ':rw,rprivate']
        body = copy.deepcopy(self.record['body'])
        body['HostConfig']['Binds'] = copy.deepcopy(source['HostConfig']['Binds'])
        before, source_before = copy.deepcopy(body), copy.deepcopy(source)
        with mock.patch.object(self.updater, 'optional_reset_enrollment', return_value=binding), \
                mock.patch.object(self.updater, 'reset_journal', return_value={'state': 'empty'}):
            self.assertEqual(self.updater.reset_candidate_body(self.record, body), before)
        self.assertEqual(source, source_before)
        self.assertEqual(self.record['controllerResetMount']['binding'], binding)
        self.assertEqual(self.record['controllerResetMount']['sourceMount'], 'present')
        retirement = self.updater.validate_retirement(self.record)
        self.assertEqual(retirement['body']['HostConfig']['Binds'], source['HostConfig']['Binds'])
        self.assertFalse(self.calls)

    def test_optional_reset_absence_is_not_partial_or_invalid_enrollment(self):
        @contextmanager
        def directory(path): yield 123
        with mock.patch.object(C.RESET, '_control_descriptor', side_effect=directory), \
                mock.patch.object(C.os, 'stat', side_effect=FileNotFoundError), \
                mock.patch.object(C.RESET, 'read_external_enrollment') as read:
            self.assertIsNone(self.updater.optional_reset_enrollment(self.record['source']))
            read.assert_not_called()
        with mock.patch.object(C.RESET, '_control_descriptor', side_effect=directory), \
                mock.patch.object(C.os, 'stat'), \
                mock.patch.object(C.D.APPS, 'digest_daemon', return_value='hashed-daemon'), \
                mock.patch.object(C.RESET, 'read_external_enrollment', side_effect=C.RESET.ResetAuthorityError('partial')):
            with self.assertRaisesRegex(ValueError, 'partial'):
                self.updater.optional_reset_enrollment(self.record['source'])

    def test_unenrolled_source_reset_mount_fails_before_mutation(self):
        for destination in (C.RESET.TARGET, C.RESET.TARGET + '/nested'):
            source = copy.deepcopy(self.record['source'])
            source['Mounts'] = [{'Destination': destination, 'Type': 'bind', 'Source': '/unverified'}]
            @contextmanager
            def directory(path): yield 123
            with mock.patch.object(C.RESET, '_control_descriptor', side_effect=directory), \
                    mock.patch.object(C.os, 'stat', side_effect=FileNotFoundError), \
                    mock.patch.object(C.RESET, 'read_external_enrollment') as read:
                with self.assertRaisesRegex(ValueError, 'no protected enrollment'):
                    self.updater.optional_reset_enrollment(source)
                read.assert_not_called()
        self.assertFalse(self.calls)

    def test_candidate_reset_mount_uses_only_enrolled_data_and_does_not_change_original(self):
        binding = {'schema': C.RESET.SCHEMA_V4, 'path': '/verified/external/data'}
        source = copy.deepcopy(self.record['source'])
        body = copy.deepcopy(self.record['body'])
        with mock.patch.object(self.updater, 'optional_reset_enrollment', return_value=binding), \
                mock.patch.object(self.updater, 'reset_journal', return_value={'state': 'empty'}), \
                mock.patch.object(C.RESET, 'binding_path', return_value=Path(binding['path'])):
            self.updater.reset_candidate_body(self.record, body)
        self.assertEqual(body['HostConfig']['Mounts'], [{'Type': 'bind', 'Source': binding['path'],
            'Target': C.RESET.TARGET, 'ReadOnly': False, 'BindOptions': {'Propagation': 'rprivate'}}])
        self.assertEqual(self.record['source'], source)
        self.assertEqual(self.record['controllerResetMount']['binding'], binding)

    def test_reset_mount_requires_runtime_isolation_and_preserves_pending_journal(self):
        binding = {'schema': C.RESET.SCHEMA_V4, 'path': '/verified/external/data'}
        self.record['controllerResetMount'] = {'schema': C.RESET_POLICY, 'binding': binding, 'sourceMount': 'absent'}
        candidate = self.objects['2' * 64]
        @contextmanager
        def directory(path): yield 123
        @contextmanager
        def file(*args, **kwargs): yield b'{}'
        self.updater.a = SimpleNamespace(protected_directory=directory, protected_file=file)
        with mock.patch.object(self.updater, 'optional_reset_enrollment', return_value=binding), \
                mock.patch.object(C.RESET, 'binding_path', return_value=Path(binding['path'])), \
                mock.patch.object(C.RESET, 'require_runtime') as runtime, \
                mock.patch.object(C.RESET, 'require_docker_isolation') as isolation, \
                mock.patch.object(C.os, 'listdir', return_value=[]):
            self.updater.require_reset_mount(self.record, candidate=candidate)
            runtime.assert_called_once_with(self.root, candidate['Mounts'], binding)
            isolation.assert_called_once_with(self.root, self.runtime.reader, binding, controller_id=candidate['Id'])
        with mock.patch.object(self.updater, 'optional_reset_enrollment', return_value=binding), \
                mock.patch.object(C.RESET, 'binding_path', return_value=Path(binding['path'])), \
                mock.patch.object(C.RESET, 'require_runtime'), mock.patch.object(C.RESET, 'require_docker_isolation'), \
                mock.patch.object(C.os, 'listdir', return_value=['active.json']) as listing:
            with self.assertRaisesRegex(ValueError, 'reset'):
                self.updater.require_reset_mount(self.record, candidate=candidate)
            listing.assert_called_once()
            self.assertFalse(self.calls)
            self.record['phase'] = 'committed'
            self.updater.require_reset_mount(self.record, candidate=candidate)
            self.assertEqual(listing.call_count, 1)

    def test_lost_candidate_create_reply_is_adopted_only_after_exact_intent_and_isolation(self):
        binding = {'schema': C.RESET.SCHEMA_V4, 'path': '/verified/external/data'}
        for schema in (C.RESET_POLICY, C.RESET_POLICY_V2):
            with self.subTest(schema=schema):
                record = copy.deepcopy(self.record)
                record.pop('candidateId')
                record.pop('candidateDefinition')
                record['controllerResetMount'] = {'schema': schema, 'binding': binding, 'sourceMount': 'absent'}
                if schema == C.RESET_POLICY_V2:
                    record['controllerResetMount']['journal'] = {'state': 'empty'}
                candidate = copy.deepcopy(self.objects['2' * 64])
                candidate['State']['Status'] = 'created'
                with mock.patch.object(self.updater, 'optional_reset_enrollment', return_value=binding), \
                        mock.patch.object(self.updater, 'lookup', return_value=candidate), \
                        mock.patch.object(self.updater, 'reset_journal', return_value={'state': 'empty'}), \
                        mock.patch.object(C.RESET, 'require_runtime'), \
                        mock.patch.object(C.RESET, 'require_docker_isolation') as isolation:
                    self.updater.require_reset_mount(record)
                self.assertEqual(record['candidateId'], candidate['Id'])
                self.assertEqual(record['candidateDefinition'], self.runtime.definition(candidate))
                isolation.assert_called_once_with(self.root, self.runtime.reader, binding, controller_id=candidate['Id'])

    def test_foreign_or_started_pending_reset_candidate_is_never_adopted(self):
        binding = {'schema': C.RESET.SCHEMA_V4, 'path': '/verified/external/data'}
        for field in ('image', 'running', 'network'):
            with self.subTest(field=field):
                record = copy.deepcopy(self.record)
                record.pop('candidateId')
                record['controllerResetMount'] = {'schema': C.RESET_POLICY_V2, 'binding': binding,
                    'sourceMount': 'absent', 'journal': {'state': 'empty'}}
                candidate = copy.deepcopy(self.objects['2' * 64])
                candidate['State']['Status'] = 'created'
                if field == 'image': candidate['Image'] = 'sha256:' + '9' * 64
                if field == 'running': candidate['State']['Running'] = True
                if field == 'network': candidate['NetworkSettings']['Networks']['managed']['NetworkID'] = 'e' * 64
                with mock.patch.object(self.updater, 'optional_reset_enrollment', return_value=binding), \
                        mock.patch.object(self.updater, 'lookup', return_value=candidate), \
                        mock.patch.object(C.RESET, 'require_docker_isolation') as isolation:
                    with self.assertRaises(ValueError): self.updater.require_reset_mount(record)
                self.assertNotIn('candidateId', record)
                isolation.assert_not_called()

    def test_reset_rollback_reconciles_retired_candidate_without_changing_original_mounts(self):
        binding = {'schema': C.RESET.SCHEMA_V4, 'path': '/verified/external/data'}
        self.record['controllerResetMount'] = {'schema': C.RESET_POLICY, 'binding': binding, 'sourceMount': 'absent'}
        self.record['candidateRetirementIntent'] = True
        original = copy.deepcopy(self.record['source'])
        @contextmanager
        def directory(path): yield 123
        self.updater.a = SimpleNamespace(protected_directory=directory)
        with mock.patch.object(self.updater, 'optional_reset_enrollment', return_value=binding), \
                mock.patch.object(C.RESET, 'binding_path', return_value=Path(binding['path'])), \
                mock.patch.object(C.RESET, 'require_runtime') as runtime, \
                mock.patch.object(C.RESET, 'require_docker_isolation') as isolation, \
                mock.patch.object(C.os, 'listdir', return_value=[]), \
                mock.patch.object(self.runtime, 'inspect', side_effect=RuntimeError('missing')), \
                mock.patch.object(self.runtime, 'engine', return_value=None):
            self.updater.require_reset_mount(self.record)
            runtime.assert_not_called()
            isolation.assert_called_once_with(self.root, self.runtime.reader, binding, controller_id=None)
        self.assertEqual(self.record['source'], original)
        self.assertFalse(self.calls)

    def test_reset_enrollment_change_blocks_candidate_before_any_mutation(self):
        binding = {'schema': C.RESET.SCHEMA_V4, 'path': '/verified/external/data'}
        self.record['controllerResetMount'] = {'schema': C.RESET_POLICY, 'binding': binding, 'sourceMount': 'absent'}
        with mock.patch.object(self.updater, 'optional_reset_enrollment', return_value={**binding, 'inode': 999}):
            with self.assertRaisesRegex(ValueError, 'enrollment changed'):
                self.updater.start_target()
        self.assertFalse(self.calls)

    def test_candidate_network_aliases_allow_only_requested_and_docker_generated_names(self):
        self.record['body']['NetworkingConfig']['EndpointsConfig']['managed']['Aliases'] = ['runtipi', 'controller']
        candidate = copy.deepcopy(self.objects['2' * 64])
        endpoint = candidate['NetworkSettings']['Networks']['managed']
        endpoint['Aliases'] = ['runtipi', 'controller', 'candidate', candidate['Id'][:12]]
        endpoint['DNSNames'] = ['runtipi', 'controller', 'candidate', candidate['Id'][:12]]
        self.updater.check_candidate_networks(self.record, candidate)
        candidate['State']['Running'] = True
        candidate['Name'] = '/runtipi'
        endpoint['Aliases'].append('runtipi')
        self.updater.check_candidate_networks(self.record, candidate)
        for aliases in (['runtipi'], ['runtipi', 'controller', 'unreviewed'],
                        ['runtipi', 'controller', self.record['source']['Id'][:12]]):
            changed = copy.deepcopy(candidate)
            changed['NetworkSettings']['Networks']['managed']['Aliases'] = aliases
            with self.assertRaisesRegex(ValueError, 'configured network aliases'):
                self.updater.check_candidate_networks(self.record, changed)
        changed = copy.deepcopy(candidate)
        changed['NetworkSettings']['Networks']['managed']['DNSNames'].append('unreviewed')
        with self.assertRaisesRegex(ValueError, 'Docker DNS names'):
            self.updater.check_candidate_networks(self.record, changed)

    def test_candidate_network_identity_is_pinned_when_running(self):
        candidate = copy.deepcopy(self.objects['2' * 64])
        candidate['NetworkSettings']['Networks']['managed']['NetworkID'] = ''
        self.updater.check_candidate_networks(self.record, candidate)
        candidate['State']['Running'] = True
        with self.assertRaises(ValueError): self.updater.check_candidate_networks(self.record, candidate)
        candidate['NetworkSettings']['Networks']['managed']['NetworkID'] = 'e' * 64
        with self.assertRaises(ValueError): self.updater.check_candidate_networks(self.record, candidate)
        candidate['NetworkSettings']['Networks']['managed']['NetworkID'] = 'f' * 64
        self.updater.check_candidate_networks(self.record, candidate)

    def test_reset_journal_accepts_only_complete_lock_free_exact_schema_and_pins_bytes(self):
        journal = {'version': 1, 'id': '47c71062-aece-4f23-8978-d4d1b7d4b8c0', 'controller': 'controller',
                   'accounts': 'keep', 'users': [1, 2], 'phase': 'complete', 'createdAt': 1800000000000}
        state = {'names': ['active.json'], 'body': json.dumps(journal).encode()}
        @contextmanager
        def directory(path): yield 123
        @contextmanager
        def file(*args, **kwargs): yield state['body']
        self.updater.a = SimpleNamespace(protected_directory=directory, protected_file=file)
        binding = {'schema': C.RESET.SCHEMA_V4}
        with mock.patch.object(C.RESET, 'binding_path', return_value=Path('/verified/reset/data')), \
                mock.patch.object(C.os, 'listdir', side_effect=lambda fd: state['names']):
            expected = self.updater.reset_journal(binding)
            self.assertEqual(expected['state'], 'complete')
            state['body'] += b' '
            self.assertNotEqual(self.updater.reset_journal(binding)['sha256'], expected['sha256'])
            for names in (['active.json', 'operation.lock'], ['unknown'], ['active.json', 'extra']):
                state['names'] = names
                with self.assertRaises(ValueError): self.updater.reset_journal(binding)
            state['names'] = ['active.json']
            for changes in ({'phase': 'recovery'}, {'version': True}, {'users': [1, 1]}, {'users': [True]},
                            {'users': [2**53]}, {'createdAt': 0}, {'id': 'invalid'}, {'controller': ''}, {'controller': '🤖' * 200}, {'extra': True}):
                state['body'] = json.dumps({**journal, **changes}).encode()
                with self.assertRaises(ValueError): self.updater.reset_journal(binding)
        self.assertFalse(self.calls)

    def test_new_controller_uses_docker_hostname_and_target_image_environment_defaults(self):
        original = copy.deepcopy(self.objects['1' * 64])
        original['Config'].update(Hostname='old-container-id', Env=['TIPI_VERSION=old', 'IMAGE_DEFAULT=old', 'CUSTOM=operator', 'ORBIS_VERSION=old'])
        publication = {'tag': 'v0.6.2', 'commit': 'c' * 40, 'digest': 'sha256:' + 'd' * 64}
        record = {'id': 'a' * 64, 'nonce': 'b' * 64,
                  'source': {'container': original, 'imageConfiguration': {'Env': ['TIPI_VERSION=old', 'IMAGE_DEFAULT=old']}},
                  'target': {'creationReference': 'sha256:' + '2' * 64, 'publication': publication}}
        body = self.runtime.base_body(record, 'candidate', {'Env': ['TIPI_VERSION=new', 'IMAGE_DEFAULT=new']})
        self.assertNotIn('Hostname', body)
        environment = dict(item.split('=', 1) for item in body['Env'])
        self.assertEqual(environment['TIPI_VERSION'], 'new')
        self.assertEqual(environment['IMAGE_DEFAULT'], 'new')
        self.assertEqual(environment['CUSTOM'], 'operator')
        self.assertEqual(environment['ORBIS_VERSION'], publication['tag'])
        self.assertEqual(environment['ORBIS_COMMIT'], publication['commit'])
        self.assertEqual(environment['ORBIS_IMAGE_DIGEST'], publication['digest'])

    def test_only_placeholder_dashboard_loses_public_resolver(self):
        prefix = 'traefik.http.routers.dashboard-secure.'
        for hostname, resolver in [('example.com', 'myresolver'), ('my.domain.net', 'myresolver'), ('example.com', 'custom')]:
            labels = {prefix + 'rule': f'Host(`{hostname}`) && PathPrefix(`/`)', prefix + 'service': 'dashboard',
                      prefix + 'tls.certresolver': resolver}
            original = labels.copy()
            C.disable_placeholder_acme(labels)
            if hostname == 'example.com' and resolver == 'myresolver':
                del original[prefix + 'tls.certresolver']
                original[prefix + 'tls'] = 'true'
            self.assertEqual(labels, original)

    def test_new_candidate_pins_only_the_reviewed_shared_dashboard_network(self):
        main = 'runtipi_tipi_main_network'
        custom = 'operator_dashboard_network'
        label = 'traefik.docker.network'
        checkpoint = {'storage': {'backupScope': C.SCOPE}}
        self.updater.snapshot = self.root / 'snapshot'
        self.updater.current = {'tag': 'v0.13.0-beta.1'}
        self.updater.target.update(tag='v0.13.0-beta.2', commit='c' * 40)
        self.updater.host = SimpleNamespace(controller_reference=lambda *_: 'published-source')
        self.updater.read = mock.Mock(side_effect=FileNotFoundError)
        self.updater.save = mock.Mock()
        self.runtime.engine = mock.Mock()
        source = self.objects['1' * 64]
        proxy = self.objects['3' * 64]
        source['Config']['Image'] = 'published-source'
        source['State']['Running'] = True
        source['Mounts'] = [{'Type': 'bind', 'Source': '/run/orbis', 'Destination': '/run/orbis', 'RW': False}]
        labels = {'com.docker.compose.project.working_dir': str(self.root), 'com.docker.compose.service': 'runtipi',
                  'traefik.enable': 'true', 'traefik.http.services.dashboard.loadbalancer.server.port': '3000',
                  'traefik.http.middlewares.runtipi.forwardauth.address': 'http://runtipi:3000/api/auth/traefik'}
        routers = {}
        for name, entrypoint in (('dashboard', 'web'), ('dashboard-secure', 'websecure')):
            rule = 'PathPrefix(`/`)'
            prefix = 'traefik.http.routers.' + name + '.'
            labels.update({prefix + 'rule': rule, prefix + 'entrypoints': entrypoint, prefix + 'service': 'dashboard'})
            routers[name + '@docker'] = {'status': 'enabled', 'rule': rule, 'entryPoints': [entrypoint],
                                        'service': 'dashboard', 'priority': 15}
            if entrypoint == 'websecure':
                labels[prefix + 'tls'] = 'true'
                routers[name + '@docker']['tls'] = {}
        proxy['Config']['Labels'] = {'com.docker.compose.project.working_dir': str(self.root),
                                    'com.docker.compose.service': 'runtipi-reverse-proxy',
                                    'com.docker.compose.project': 'runtipi'}
        source_networks = {C.CORE_NETWORK: {'NetworkID': 'd' * 64}, main: {'NetworkID': 'e' * 64}}
        shared = {main: source_networks[main]}
        private_route = {main: {'NetworkID': '0' * 64}}
        alternative = {custom: {'NetworkID': 'f' * 64}}
        by_name = {'runtipi': source, 'runtipi-reverse-proxy': proxy,
                   'runtipi-db': self.objects['4' * 64], 'runtipi-queue': self.objects['5' * 64]}
        self.runtime.inspect = lambda name: copy.deepcopy(by_name[name])
        self.runtime.proxy_routers = mock.Mock(return_value=routers)
        cases = [
            (source_networks, shared, None, main),
            ({C.CORE_NETWORK: source_networks[C.CORE_NETWORK], **alternative}, alternative, custom, custom),
            ({**source_networks, **alternative}, {**shared, **alternative}, custom, custom),
            ({**source_networks, **alternative}, {**shared, **alternative}, None, None),
            (source_networks, shared, C.CORE_NETWORK, None),
            (source_networks, private_route, None, None),
        ]
        for original, attached, explicit, expected in cases:
            with self.subTest(explicit=explicit, proxy_networks=list(attached), expected=expected):
                source['Config']['Labels'] = labels if explicit is None else {**labels, label: explicit}
                source['NetworkSettings']['Networks'] = original
                proxy['NetworkSettings']['Networks'] = attached
                self.runtime.reader._object.side_effect = [{'ID': 'fixture-daemon'}, self.objects['2' * 64]]
                self.updater.save.reset_mock()
                with (
                    mock.patch.object(C.PLAN, 'is_runtipi_412_upgrade', return_value=False),
                    mock.patch.object(self.updater, 'reset_candidate_body', side_effect=lambda _record, body: body),
                    mock.patch.object(self.updater, 'proxy_candidate_body', side_effect=lambda body, **_: body),
                    mock.patch.object(self.updater, 'preserved', side_effect=RuntimeError('fixture stops before probe')),
                ):
                    if expected is None:
                        with self.assertRaises(ValueError):
                            self.updater.prepare(checkpoint)
                        self.updater.save.assert_not_called()
                    else:
                        with self.assertRaisesRegex(RuntimeError, 'fixture stops before probe'):
                            self.updater.prepare(checkpoint)
                        self.updater.save.assert_called_once()
                        saved = self.updater.save.call_args.args[0]
                        candidate = saved['body']['Labels']
                        self.assertEqual(candidate[label], expected)
                        self.assertEqual({key: candidate[key] for key in labels}, labels)
                        self.assertEqual(saved['source']['Config']['Labels'].get(label), explicit)
                        self.assertEqual(self.updater.source_reconstruction_body(saved)['Labels'].get(label), explicit)
                self.runtime.engine.assert_not_called()

        # A missing physical broker is allowed only when both pinned images agree.
        del by_name['runtipi-queue']
        checkpoint.update(queueBackend=C.TOOLS.POSTGRES_QUEUE, roles={'1' * 64: 'controller', '4' * 64: 'database'})
        proxy['NetworkSettings']['Networks'] = shared
        source['NetworkSettings']['Networks'] = source_networks
        source_networks[C.CORE_NETWORK]['IPAddress'] = '172.20.0.2'
        by_name['runtipi-db']['NetworkSettings']['Networks'] = {C.CORE_NETWORK: {'NetworkID': 'd' * 64}}
        config = {'Labels': {'io.orbis.queue.backend': C.TOOLS.POSTGRES_QUEUE}}
        self.runtime.image.return_value = {'Config': config}
        identity = {'name': 'tipi', 'user': 'tipi', 'oid': 43}
        state = {'oid': 43, 'idle': True, 'listeners': [{'pid': 1, 'started': 'start-1', 'address': '172.20.0.2',
                                                        'user': 'tipi', 'database': 'tipi'}]}
        with (mock.patch.object(self.updater, 'reset_candidate_body', side_effect=lambda _record, body: body),
              mock.patch.object(self.updater, 'proxy_candidate_body', side_effect=lambda body, **_: body),
              mock.patch.object(self.updater, 'preserved', side_effect=RuntimeError('fixture stops before probe'))):
            self.runtime.reader._object.side_effect = [{'ID': 'fixture-daemon'}, self.objects['2' * 64]]
            with self.assertRaisesRegex(C.CapabilityError, 'preserve the PostgreSQL queue'):
                self.updater.prepare(checkpoint)
            target = {'Id': self.objects['2' * 64]['Image'], 'Config': config}
            self.runtime.reader._object.side_effect = [{'ID': 'fixture-daemon'}, target, identity, state]
            with self.assertRaisesRegex(RuntimeError, 'fixture stops before probe'):
                self.updater.prepare(checkpoint)
            saved = self.updater.save.call_args.args[0]
            self.assertEqual(set(saved['peers']), {'runtipi-db'})
            self.assertEqual(saved['postgresQueue'], identity)

    def test_capability_probe_never_starts_or_mounts_any_host_data(self):
        checkpoint = {'storage': {'backupScope': C.SCOPE}}
        self.record['checkpoint'] = checkpoint
        self.record.pop('candidateId')
        self.updater.lookup = mock.Mock(side_effect=ValueError('missing'))
        probe = {'Id': '6' * 64, 'Image': 'sha256:' + '2' * 64,
                 'Config': {'Labels': {'io.orbis.controller-probe': 'b' * 64}},
                 'State': {'Running': False}, 'Mounts': [], 'HostConfig': {'NetworkMode': 'none'}}
        self.objects[probe['Id']] = probe
        self.runtime.engine = mock.Mock(return_value=json.dumps({'Id': probe['Id']}).encode())
        def archive(capability):
            output = io.BytesIO()
            body = json.dumps(capability).encode()
            with tarfile.open(fileobj=output, mode='w:') as tar:
                info = tarfile.TarInfo('controller-overlay-capability.json')
                info.size = len(body)
                tar.addfile(info, io.BytesIO(body))
            return output.getvalue()
        original_record = copy.deepcopy(self.record)
        rejected_storage = {
            **original_record, 'checkpoint': checkpoint,
            'probeId': probe['Id'], 'probeBody': {
                'Image': self.updater.target['image'] + '@' + self.updater.target['digest'],
                'Labels': {'io.orbis.controller-probe': original_record['nonce']},
                'HostConfig': {'NetworkMode': 'none', 'RestartPolicy': {'Name': 'no', 'MaximumRetryCount': 0}},
            },
        }
        self.record = copy.deepcopy(rejected_storage)
        self.runtime.bounded_output = mock.Mock(return_value=archive(C.CLI_CAPABILITY))
        def prepare_conflicting_storage(record):
            record['cliStorage'] = {'source': 'unapproved'}
        def check_candidate(body, *, transform):
            if cli.called:
                raise ValueError('container exposes protected enrollment or identity')
            return body
        with mock.patch.object(self.updater, 'prepare_cli_storage', side_effect=prepare_conflicting_storage) as cli, \
                mock.patch.object(self.updater, 'proxy_candidate_body', side_effect=check_candidate):
            with self.assertRaisesRegex(ValueError, 'exposes protected enrollment'):
                self.updater.prepare(checkpoint)
        self.assertEqual(self.record, rejected_storage)
        self.assertEqual(self.calls, [])

        cases = [(False, {**C.CAPABILITY, 'version': 2}, False),
                 (False, C.NO_BACKUP_CAPABILITY, False),
                 (True, C.NO_BACKUP_CAPABILITY, True),
                 (False, C.CLI_CAPABILITY, True), (True, C.CLI_CAPABILITY, True),
                 (False, C.NETWORK_CAPABILITY, True), (True, C.NETWORK_CAPABILITY, True),
                 (False, C.CAPABILITY, True), (True, C.CAPABILITY, True)]
        for without_backup, capability, accepted in cases:
            with self.subTest(without_backup=without_backup, capability=capability):
                self.record = copy.deepcopy(original_record)
                self.objects[probe['Id']] = copy.deepcopy(probe)
                self.calls.clear()
                review = copy.deepcopy(checkpoint)
                if without_backup:
                    review['backupPolicy'] = 'none'
                    self.record['schema'] = C.NO_BACKUP_POLICY
                self.record['checkpoint'] = review
                self.runtime.bounded_output = mock.Mock(return_value=archive(capability))
                with mock.patch.object(C.TOOLS, 'validate_review'), \
                        mock.patch.object(self.updater, 'prepare_cli_storage') as cli, \
                        mock.patch.object(C.CoreNetwork, 'prepare') as network, \
                        mock.patch.object(C.BOOTSTRAP, 'probe', return_value={'profile': C.BOOTSTRAP.CAPABLE}):
                    if accepted:
                        self.updater.prepare(review)
                    else:
                        with self.assertRaises(C.CapabilityError):
                            self.updater.prepare(review)
                self.assertEqual(cli.call_count, int(accepted and capability in (C.CLI_CAPABILITY, C.NETWORK_CAPABILITY)))
                self.assertEqual(network.call_count, int(accepted and capability == C.NETWORK_CAPABILITY))
                intent = self.runtime.engine.call_args.args[2]
                self.assertNotIn('Binds', intent['HostConfig'])
                self.assertNotIn('Mounts', intent['HostConfig'])
                self.assertEqual(intent['HostConfig']['NetworkMode'], 'none')
                self.assertFalse(self.objects['1' * 64]['State']['Running'])
                self.assertEqual(self.calls, [['rm', probe['Id']]] if accepted else [])
                if accepted:
                    self.assertEqual(self.record['phase'], 'prepared')

    def test_real_cli_storage_is_prepared_only_after_target_capability_and_health_seals_the_backend_key(self):
        with tempfile.TemporaryDirectory(prefix='controller-cli-flow-') as directory, mock.patch.object(C, 'CLI_OWNER', os.geteuid()):
            self.root = Path(directory) / 'installation'
            self.root.mkdir(mode=0o700)
            self.updater.root = self.root
            self.runtime.reader._object.return_value = {'ID': 'fixture-daemon', 'SecurityOptions': []}
            self.record.pop('candidateId')
            review = {'storage': {'backupScope': C.SCOPE}}
            self.record['checkpoint'] = review
            self.updater.lookup = mock.Mock(side_effect=ValueError('missing'))
            probe = {'Id': '6' * 64, 'Image': 'sha256:' + '2' * 64,
                     'Config': {'Labels': {'io.orbis.controller-probe': 'b' * 64}},
                     'State': {'Running': False}, 'Mounts': [], 'HostConfig': {'NetworkMode': 'none'}}
            self.objects[probe['Id']] = probe
            self.runtime.engine = mock.Mock(return_value=json.dumps({'Id': probe['Id']}).encode())
            output = io.BytesIO()
            payload = json.dumps(C.CLI_CAPABILITY).encode()
            with tarfile.open(fileobj=output, mode='w:') as archive:
                entry = tarfile.TarInfo('controller-overlay-capability.json')
                entry.size = len(payload)
                archive.addfile(entry, io.BytesIO(payload))
            self.runtime.bounded_output = mock.Mock(return_value=output.getvalue())
            with mock.patch.object(C.BOOTSTRAP, 'probe', return_value={'profile': C.BOOTSTRAP.CAPABLE}):
                prepared = self.updater.prepare(review)
            self.assertEqual(prepared['phase'], 'prepared')
            self.assertIsNone(prepared['cliStorage']['keySha256'])
            self.assertEqual(list((self.root / '.secrets').iterdir()), [])
            self.assertEqual(self.calls, [['rm', probe['Id']]])
            candidate = self.objects['2' * 64]
            candidate['Mounts'] = [{'Type': 'bind', 'Source': str(self.root / '.secrets'), 'Destination': C.CLI_TARGET, 'RW': True}]
            candidate['State'].update(Running=True, Status='running')
            candidate['Name'] = '/runtipi'
            prepared['candidateId'] = candidate['Id']
            with self.assertRaisesRegex(ValueError, 'did not establish'):
                self.updater.healthy(prepared, candidate['Id'], candidate['Image'])
            key = self.root / '.secrets/cli-secret'
            key.write_bytes(os.urandom(32).hex().encode())
            key.chmod(0o600)
            self.updater.healthy(prepared, candidate['Id'], candidate['Image'])
            self.assertEqual(prepared['cliStorage']['keySha256'], C.hashlib.sha256(key.read_bytes()).hexdigest())
            self.assertNotIn(key.read_text(), json.dumps(prepared))
            self.updater.save(prepared)
            key.write_bytes(os.urandom(32).hex().encode())
            with self.assertRaisesRegex(ValueError, 'storage changed'):
                self.updater.preserved(self.updater.read())

    def test_protected_commit_retires_only_stopped_original_and_reconciles_lost_reply(self):
        self.updater.start_target()
        def engine(method, route, **options):
            self.assertEqual(method, 'GET')
            self.assertEqual(route, '/containers/' + '1' * 64 + '/json')
            original = self.objects.get('1' * 64)
            return None if original is None else json.dumps(original).encode()
        self.runtime.engine = engine
        change = self.runtime.change
        def lost_reply(arguments):
            change(arguments)
            if arguments == ['rm', '1' * 64]: raise RuntimeError('reply lost')
        self.runtime.change = lost_reply
        self.assertTrue(self.updater.commit())
        self.assertEqual(self.record['phase'], 'committed')
        self.assertNotIn('1' * 64, self.objects)
        self.assertFalse(self.updater.commit())
        self.assertFalse(self.record['cleanupRequired'])
        self.assertTrue(self.objects['2' * 64]['State']['Running'])
        self.assertFalse(any('3' * 64 in call for call in self.calls))

    def select_no_backup(self):
        self.record['schema'] = C.NO_BACKUP_POLICY
        self.record['checkpoint'] = {'backupPolicy': 'none', 'journal': '/fixture/handoff', 'storage': {'backupScope': C.SCOPE}}
        proof = {'schema': C.TOOLS.NO_BACKUP_SCHEMA, 'stage': 'ready', 'backupCreated': False, 'review': copy.deepcopy(self.record['checkpoint'])}
        patch = mock.patch.object(C.TOOLS, 'read_no_backup_handoff', return_value=proof)
        self.handoff_reader = patch.start()
        self.addCleanup(patch.stop)

    def replacement_boundary(self):
        self.select_no_backup()
        self.updater.check_no_backup_handoff(self.record)
        self.record.update(phase='replacing', unbackedWritesPossible=True,
                           sourceRetirement={'phase':'retired','handoffSha256':self.record['noBackupHandoffSha256']},
                           coreNetwork={'goal':'target','id':'f' * 64, 'active':None, 'retirement':None,
                                        'peers':{n:[C.CORE_NETWORK] for n in self.record['peers']}})
        self.updater.validate_retirement = mock.Mock(return_value=self.record['sourceRetirement'])
        self.updater.optional_container = mock.Mock(return_value=None)
        self.enterContext(mock.patch.object(C.CoreNetwork, 'verify'))
        candidate = self.objects['2' * 64]
        candidate.update(Name='/runtipi', RestartCount=0)
        candidate['State'].update(Status='created', StartedAt='0001-01-01T00:00:00Z')
        return candidate

    def test_resume_never_started_replacement_and_recheck_running_target_without_replay(self):
        self.replacement_boundary()
        self.updater.resume_replacement(self.updater.read())
        self.assertEqual(self.calls, [['start', n * 64] for n in '452'])
        self.calls.clear()
        self.record['phase'] = 'replacing'
        self.updater.resume_replacement(self.updater.read())
        self.assertEqual(self.calls, [])

    def test_resume_rejects_partial_start_and_changed_handoff(self):
        candidate = self.replacement_boundary()
        for obj, changes in [(candidate['State'], {'Status':'exited'}), (candidate, {'RestartCount':1}),
                             (self.objects['4' * 64]['State'], {'Running':True, 'Status':'running'}),
                             (self.record['sourceRetirement'], {'handoffSha256':'e' * 64}),
                             (self.record['coreNetwork'], {'goal':'source'})]:
            with self.subTest(changes=changes), mock.patch.dict(obj, changes), self.assertRaises(ValueError):
                self.updater.resume_replacement(self.updater.read())
        self.assertFalse(self.calls)

    def test_large_app_inventory_checks_every_definition_in_bounded_batches(self):
        apps = {f'{n:064x}': {**self.objects['1' * 64], 'Id': f'{n:064x}'} for n in range(34)}
        self.record['appIdentities'] = {key: {'running': False, 'startedAt': raw['State']['StartedAt'],
                                            'definition': self.runtime.definition(raw)} for key, raw in apps.items()}
        def inspect(args):
            self.assertEqual(args[:4], ['container', 'inspect', '--format', '{{json .}}'])
            return '\n'.join(json.dumps(apps[key]) for key in reversed(args[4:]))
        self.runtime.reader._read.side_effect = inspect
        self.updater.preserved(self.record)
        self.assertEqual([len(call.args[0]) - 4 for call in self.runtime.reader._read.call_args_list], [16, 16, 2])
        apps[f'{33:064x}']['State'] = {**apps[f'{33:064x}']['State'], 'Running': True}
        with self.assertRaisesRegex(ValueError, 'preserved application'):
            self.updater.preserved(self.record)
        self.runtime.reader._read.side_effect = lambda args: inspect(args[:-1])
        with self.assertRaisesRegex(ValueError, 'different preserved'):
            self.updater.preserved(self.record)
        self.assertFalse(self.calls)

    def test_prepared_handoff_rechecks_only_observations_before_first_write(self):
        self.select_no_backup()
        self.record.pop('candidateId')
        self.record['phase'] = 'prepared'
        save = mock.Mock(wraps=self.updater.save)
        with mock.patch.object(self.updater, 'save', save), mock.patch.object(C.time, 'sleep'), \
                mock.patch.object(self.updater, 'preserved', side_effect=[ValueError('transient'), None]) as observed:
            self.updater.checked_handoff()
            self.assertEqual(observed.call_count, 2)
            save.assert_called_once()
        self.assertIn('noBackupHandoffSha256', self.record)
        self.assertFalse(self.calls)

    def test_prepared_handoff_refuses_persistent_failure_or_changed_record_without_writes(self):
        self.select_no_backup()
        self.record.pop('candidateId')
        self.record['phase'] = 'prepared'
        with mock.patch.object(self.updater, 'save') as save, mock.patch.object(C.time, 'sleep') as wait, \
                mock.patch.object(self.updater, 'preserved', side_effect=ValueError('mismatch')) as observed:
            with self.assertRaisesRegex(ValueError, 'mismatch'):
                self.updater.checked_handoff()
            self.assertEqual(observed.call_count, 3)
            wait.side_effect = lambda _: self.record.update(nonce='changed')
            with self.assertRaisesRegex(ValueError, 'changed during verification'):
                self.updater.checked_handoff()
            self.assertEqual(observed.call_count, 4)
            save.assert_not_called()
        self.assertFalse(self.calls)

    def test_no_backup_missing_handoff_or_running_peer_blocks_before_effects(self):
        self.select_no_backup()
        self.handoff_reader.side_effect = ValueError('handoff unavailable')
        with self.assertRaisesRegex(ValueError, 'handoff unavailable'):
            self.updater.start_target()
        self.assertFalse(self.calls)
        self.handoff_reader.side_effect = None
        self.objects['4' * 64]['State']['Running'] = True
        with self.assertRaisesRegex(ValueError, 'peers must be stopped'):
            self.updater.start_target()
        self.assertFalse(self.calls)

    def test_unbacked_start_persists_write_intent_before_any_peer_or_controller_start(self):
        self.select_no_backup()
        change = self.runtime.change
        def observe(arguments):
            if arguments[0] == 'start':
                self.assertIs(self.record.get('unbackedWritesPossible'), True)
            change(arguments)
        self.runtime.change = observe
        self.updater.start_target()
        self.assertEqual(self.record['phase'], 'active')
        self.assertTrue(self.record['unbackedWritesPossible'])

    def test_unbacked_lost_start_reply_cannot_trigger_legacy_rollback_or_data_restore(self):
        self.select_no_backup()
        change = self.runtime.change
        def lost_reply(arguments):
            change(arguments)
            if arguments[0] == 'start':
                raise RuntimeError('start reply lost')
        self.runtime.change = lost_reply
        with self.assertRaisesRegex(RuntimeError, 'start reply lost'):
            self.updater.start_target()
        self.assertTrue(self.record['unbackedWritesPossible'])
        self.calls.clear()
        for operation in [self.updater.stop_for_rollback, self.updater.start_original, self.updater.restore_reconstructed_checkpoint,
                          lambda: self.updater.ensure_rollback_source(self.record)]:
            with self.assertRaises(C.NoBackupRecoveryRequired):
                operation()
        self.assertFalse(self.calls)

    def test_no_backup_handoff_is_pinned_and_retirement_never_reads_a_backup(self):
        self.select_no_backup()
        retirement = {}
        self.record['sourceRetirement'] = retirement
        with mock.patch.object(self.updater, 'validate_retirement', return_value=retirement), \
                mock.patch.object(self.updater, 'require_reset_excluded') as excluded, \
                mock.patch.object(C.TOOLS, 'read_record') as legacy, \
                mock.patch.object(C.TOOLS.STORAGE, 'verified_manifest') as archive:
            self.updater.checkpoint_manifest(self.record)
            self.assertEqual(retirement['handoffSha256'], self.record['noBackupHandoffSha256'])
            self.assertNotIn('checkpointManifestSha256', retirement)
            self.handoff_reader.assert_called_with(Path('/fixture/handoff'), self.root, self.runtime.reader, verify_runtime=False)
            excluded.assert_called_once()
            legacy.assert_not_called()
            archive.assert_not_called()
            self.handoff_reader.return_value['id'] = 'changed-proof'
            with self.assertRaisesRegex(ValueError, 'handoff changed'):
                self.updater.checkpoint_manifest(self.record)
        self.assertFalse(self.calls)

    def test_no_backup_schema_and_review_marker_must_agree(self):
        self.select_no_backup()
        self.assertTrue(C.unbacked(self.record))
        self.record['schema'] = C.POLICY
        with self.assertRaises(ValueError):
            C.unbacked(self.record)
        self.record['schema'] = C.NO_BACKUP_POLICY
        self.record['checkpoint'] = {}
        with self.assertRaises(ValueError):
            C.unbacked(self.record)

    def test_412_readiness_retries_the_runtime_reader_broker_startup_exit(self):
        self.runtime.reader = C.D.APPS.Docker('fixture')
        detect = C.D.APPS.DETECT
        database = ['docker', '--context', 'fixture', 'exec', '4' * 64, 'pg_isready', '-U', 'tipi', '-d', 'tipi']
        broker = ['docker', '--context', 'fixture', 'exec', '5' * 64, 'rabbitmq-diagnostics', '-q', 'check_running']
        responses = [
            detect.subprocess.CompletedProcess(database, 0, stdout='accepting connections'),
            detect.subprocess.CompletedProcess(broker, 69, stdout=''),
            detect.subprocess.CompletedProcess(broker, 0, stdout=''),
        ]
        with mock.patch.object(detect.subprocess, 'run', side_effect=responses) as run, \
                mock.patch.object(C.time, 'sleep') as sleep:
            self.updater.wait_migration_peers(self.record)
        self.assertEqual([call.args[0] for call in run.call_args_list], [database, broker, broker])
        sleep.assert_called_once_with(1)

    def test_412_readiness_reports_timeout_when_runtime_reader_probe_still_fails(self):
        self.runtime.reader = C.D.APPS.Docker('fixture')
        detect = C.D.APPS.DETECT
        responses = [
            detect.subprocess.CompletedProcess(['pg_isready'], 0, stdout='accepting connections'),
            detect.subprocess.CompletedProcess(['rabbitmq-diagnostics'], 69, stdout=''),
        ]
        with mock.patch.object(detect.subprocess, 'run', side_effect=responses), \
                mock.patch.object(C.time, 'monotonic', side_effect=[0, 90]), \
                mock.patch.object(C.time, 'sleep') as sleep, \
                self.assertRaisesRegex(RuntimeError, 'database or broker did not become ready') as raised:
            self.updater.wait_migration_peers(self.record)
        self.assertIsInstance(raised.exception.__cause__, detect.InspectionError)
        sleep.assert_not_called()

    def postgres_record(self):
        del self.record['peers']['runtipi-queue']
        del self.record['peerDefinitions']['runtipi-queue']
        self.record.update(checkpoint={'queueBackend': C.TOOLS.POSTGRES_QUEUE,
                                       'roles': {'1' * 64: 'controller', '4' * 64: 'database'}},
                           targetQueueBackend=C.TOOLS.POSTGRES_QUEUE, postgresQueue={'user': 'tipi', 'name': 'tipi', 'oid': 42})

    def test_postgres_review_pins_current_listener_database_and_address(self):
        self.postgres_record()
        self.record['source']['NetworkSettings']['Networks']['managed']['IPAddress'] = '172.20.0.2'
        identity = {'name': 'orbis_restore_123', 'user': 'tipi', 'oid': 43}
        listener = {'address': '172.20.0.2', 'pid': 100, 'user': 'tipi', 'database': identity['name'], 'started': 'started'}
        state = {'oid': 43, 'idle': True, 'listeners': [listener]}
        self.runtime.reader._object.side_effect = [identity, state, identity, state]
        self.updater.review_postgres_queue(self.record)
        self.assertEqual(self.record['postgresQueue'], identity)
        listener['address'] = '172.20.0.5'
        with self.assertRaisesRegex(C.COMPAT.CompatibilityError, 'listener'):
            self.updater.review_postgres_queue(self.record)

    def test_postgres_upgrade_waits_for_only_database_and_rechecks_paused_queue(self):
        self.postgres_record()
        read = mock.Mock()
        self.runtime.reader._read = read
        original = self.runtime.reader._object
        def observe(args):
            if args[0] == 'exec':
                self.assertEqual(args[1:3], ['4' * 64, 'psql'])
                self.assertIn('public.orbis_queue_jobs', args[-1])
                return {'oid': 42, 'idle': True, 'listeners': []}
            return original(args)
        self.runtime.reader._object = observe
        self.updater.start_target()
        read.assert_called_once_with(['exec', '4' * 64, 'pg_isready', '-U', 'tipi', '-d', 'tipi'])
        self.assertIn(['start', '4' * 64], self.calls)
        self.assertNotIn(['start', '5' * 64], self.calls)
        self.assertIn(['start', self.record['candidateId']], self.calls)

    def test_postgres_upgrade_refuses_missing_legacy_peer_and_wrong_database(self):
        self.postgres_record()
        bad = copy.deepcopy(self.record)
        del bad['checkpoint']['queueBackend']
        with self.assertRaisesRegex(ValueError, 'peer set'):
            self.updater.peer_names(bad)
        self.record['peers']['runtipi-db']['Id'] = '6' * 64
        with self.assertRaisesRegex(ValueError, 'peer identity'):
            self.updater.peer_names(self.record)

    def test_postgres_upgrade_refuses_pending_jobs_or_listener_after_controller_stop(self):
        self.postgres_record()
        for state in ({'oid': 42, 'idle': False, 'listeners': []}, {'oid': 42, 'idle': True, 'listeners': [{}]},
                      {'oid': 1, 'idle': True, 'listeners': []}):
            self.runtime.reader._object = mock.Mock(return_value=state)
            with self.assertRaises(C.COMPAT.CompatibilityError):
                self.updater.require_postgres_idle(self.record)

    def test_412_target_waits_for_peers_and_verifies_database_before_and_after_start(self):
        installed = {"ledger": [{"createdAt": 1, "hash": "a" * 64}], "pendingApps": 0, "postgresMajor": 15}
        migrated = {**installed, "ledger": [*installed["ledger"], {"createdAt": 2, "hash": "b" * 64}]}
        self.record.update(current={"runtipiCompatibility": "4.10.1"}, target={"runtipiCompatibility": "4.12.0"},
            migrationCompatibility={"database": installed,
                                    "image": {"imageId": self.record["targetImageId"], "ledger": migrated["ledger"]}})
        candidate = self.record["candidateId"]
        def inspect_ledger(_reader, _database, *, require_idle=True):
            self.assertEqual(["start", candidate] in self.calls, not require_idle)
            return installed if require_idle else migrated
        with mock.patch.object(self.updater, 'wait_migration_peers') as ready, \
                mock.patch.object(C.COMPAT, 'database', side_effect=inspect_ledger) as ledger, \
                mock.patch.object(C.COMPAT, 'idle_app_queue') as queue:
            self.updater.start_target()
        self.assertEqual(ledger.call_count, 2)
        ready.assert_called_once()
        queue.assert_called_once_with(self.runtime.reader, self.record['peers']['runtipi-queue']['Id'], stopped_controller=True)
        self.assertEqual(self.record['phase'], 'active')

    def test_target_start_preserves_proxy_and_reuses_database_and_queue_ids(self):
        proxy_before = copy.deepcopy(self.objects['3' * 64])
        progress = []
        def observe(phase):
            self.assertEqual(self.record['phase'], 'replacing')
            self.assertEqual(self.objects['2' * 64]['State']['Running'], phase == 'verifying')
            self.assertEqual(self.objects['1' * 64]['Name'], '/runtipi' if phase == 'restarting' else '/original')
            self.assertEqual(['start', '4' * 64] in self.calls, phase != 'restarting')
            progress.append(phase)
        with mock.patch.object(self.updater, 'healthy', wraps=self.updater.healthy) as healthy:
            self.updater.start_target(progress=observe)
        self.assertEqual(progress, ['restarting', 'verifying'])
        healthy.assert_called_once()
        self.assertEqual(self.objects['1' * 64]['Name'], '/original')
        self.assertEqual(self.objects['2' * 64]['Name'], '/runtipi')
        self.assertEqual(self.calls, [['rename', '1' * 64, 'original'], ['rename', '2' * 64, 'runtipi'],
                                     ['start', '4' * 64], ['start', '5' * 64], ['start', '2' * 64]])
        self.assertEqual(self.objects['3' * 64], proxy_before)
        self.assertEqual(self.record['phase'], 'active')

    def test_rollback_restores_original_controller_without_touching_proxy(self):
        self.updater.start_target()
        self.calls.clear()
        protected = self.updater.stop_for_rollback()
        self.assertNotIn('2' * 64, self.objects)
        self.assertEqual(self.objects['1' * 64]['Name'], '/runtipi')
        self.updater.start_original()
        self.updater.restore_policies(target=False)
        self.assertTrue(self.objects['1' * 64]['State']['Running'])
        self.assertEqual(self.record['phase'], 'rolled-back')
        self.assertFalse(any('3' * 64 in call for call in self.calls))
        self.assertEqual(protected['source']['Id'], '1' * 64)

    def test_proxy_definition_mount_static_and_start_generation_drift_fail_before_replacement(self):
        for mutate in (
                lambda: self.objects['3' * 64]['Config']['Labels'].update(unreviewed='true'),
                lambda: self.objects['3' * 64]['Mounts'][1].update(Source='/unreviewed'),
                lambda: self.objects['3' * 64]['State'].update(StartedAt='different'),
                lambda: setattr(self.runtime.observed_proxy_static_digest, 'return_value', 'b' * 64)):
            with self.subTest(mutate=mutate):
                saved = copy.deepcopy(self.objects)
                mutate()
                with self.assertRaises(ValueError): self.updater.start_target()
                self.assertFalse(self.calls)
                self.objects = saved
                self.runtime.observed_proxy_static_digest.return_value = 'a' * 64

    def test_source_or_candidate_definition_drift_fails_before_replacement(self):
        for identifier in ('1' * 64, '2' * 64):
            with self.subTest(identifier=identifier):
                saved = copy.deepcopy(self.objects)
                self.objects[identifier]['Config']['Labels']['changed'] = 'yes'
                with self.assertRaises(ValueError): self.updater.start_target()
                self.assertFalse(self.calls)
                self.objects = saved

    def test_restart_remains_current_until_target_is_healthy(self):
        progress = []
        state = self.objects['2' * 64]['State']
        state['Health']['Status'] = 'starting'

        def wait_for_health(seconds):
            self.assertTrue(state['Running'])
            self.assertEqual(progress, ['restarting'])
            state['Health']['Status'] = 'healthy'

        with mock.patch.object(C.time, 'sleep', side_effect=wait_for_health) as wait:
            self.updater.start_target(progress=progress.append)
        wait.assert_called_once_with(1)
        self.assertEqual(progress, ['restarting', 'verifying'])

    def test_target_health_failure_keeps_original_for_recovery(self):
        original_change = self.runtime.change
        def change(arguments):
            original_change(arguments)
            if arguments == ['start', '2' * 64]:
                self.objects['2' * 64]['State'].update(Status='exited', Running=False)
        self.runtime.change = change
        progress = []
        with self.assertRaises(RuntimeError): self.updater.start_target(progress=progress.append)
        self.assertEqual(progress, ['restarting'])
        self.assertIn('1' * 64, self.objects)
        self.assertFalse(self.objects['1' * 64]['State']['Running'])
        self.assertFalse(any('3' * 64 in call for call in self.calls))
        self.updater.stop_for_rollback()
        self.updater.start_original()
        self.assertTrue(self.objects['1' * 64]['State']['Running'])


class CliStorageTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='controller-cli-')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / 'installation'
        self.root.mkdir(mode=0o700)
        self.owner = mock.patch.object(C, 'CLI_OWNER', os.geteuid())
        self.owner.start()
        self.addCleanup(self.owner.stop)
        self.updater = C.ControllerUpdate.__new__(C.ControllerUpdate)
        self.updater.root = self.root
        self.updater.runtime = SimpleNamespace(reader=mock.Mock())
        self.updater.runtime.reader._object.return_value = {'ID': 'fixture-daemon', 'SecurityOptions': ['name=seccomp']}
        self.record = {'source': {'Mounts': []}, 'body': {'HostConfig': {'Binds': []}, 'User': ''}}

    def key(self, value=None):
        folder = self.root / '.secrets'
        folder.mkdir(mode=0o700, exist_ok=True)
        key = folder / 'cli-secret'
        key.write_bytes(value if value is not None else os.urandom(32).hex().encode())
        key.chmod(0o600)
        return key

    def test_private_directory_creation_is_durable_idempotent_and_does_not_generate_a_key(self):
        with self.assertRaises(FileNotFoundError): C.cli_storage(self.root)
        self.assertFalse((self.root / '.secrets').exists())
        first = C.cli_storage(self.root, create=True)
        self.assertEqual(first, C.cli_storage(self.root, create=True))
        self.assertIsNone(first['keySha256'])
        self.assertEqual(stat.S_IMODE((self.root / '.secrets').stat().st_mode), 0o700)
        self.assertEqual(list((self.root / '.secrets').iterdir()), [])

    def test_existing_key_is_observed_without_modification_or_key_bytes_in_the_receipt(self):
        key = self.key()
        before = C.cli_file_identity(key.stat())
        receipt = C.cli_storage(self.root, create=True)
        self.assertEqual(before, C.cli_file_identity(key.stat()))
        self.assertNotIn(key.read_text(), json.dumps(receipt))
        self.assertEqual(receipt['keySha256'], C.hashlib.sha256(key.read_bytes()).hexdigest())

    def test_partial_malformed_exposed_and_hardlinked_keys_are_preserved_and_refused(self):
        key = self.key()
        for value in (b'', b'invalid', os.urandom(33).hex().encode(), os.urandom(32).hex().encode() + b'\n'):
            key.write_bytes(value)
            with self.assertRaises(ValueError): C.cli_storage(self.root, create=True)
            self.assertEqual(key.read_bytes(), value)
        self.key()
        key.chmod(0o640)
        with self.assertRaises(ValueError): C.cli_storage(self.root, create=True)
        self.assertEqual(stat.S_IMODE(key.stat().st_mode), 0o640)
        key.chmod(0o600)
        os.link(key, self.root / 'alias')
        with self.assertRaises(ValueError): C.cli_storage(self.root, create=True)
        self.assertTrue((self.root / 'alias').exists())

    def test_symlink_key_directory_and_root_paths_are_refused(self):
        outside = self.root.parent / 'outside'
        outside.mkdir(mode=0o700)
        private = self.root / '.secrets'
        private.symlink_to(outside, target_is_directory=True)
        with self.assertRaises(OSError): C.cli_storage(self.root, create=True)
        private.unlink()
        private.mkdir(mode=0o700)
        (private / 'cli-secret').symlink_to(outside / 'missing')
        with self.assertRaises(OSError): C.cli_storage(self.root, create=True)
        alias = self.root.parent / 'root-alias'
        alias.symlink_to(self.root, target_is_directory=True)
        with self.assertRaises(OSError): C.cli_storage(alias, create=True)
        self.assertEqual(list(outside.iterdir()), [])

    def test_directory_permissions_and_parent_exposure_are_not_repaired_silently(self):
        private = self.root / '.secrets'
        private.mkdir(mode=0o755)
        with self.assertRaises(ValueError): C.cli_storage(self.root, create=True)
        self.assertEqual(stat.S_IMODE(private.stat().st_mode), 0o755)
        private.chmod(0o700)
        self.root.chmod(0o777)
        with self.assertRaises(ValueError): C.cli_storage(self.root, create=True)

    def test_directory_sync_failure_retains_private_storage_and_retry_reuses_it(self):
        with mock.patch.object(C.os, 'fsync', side_effect=OSError('durability fixture')):
            with self.assertRaises(OSError): C.cli_storage(self.root, create=True)
        inode = (self.root / '.secrets').stat().st_ino
        self.assertEqual(C.cli_storage(self.root, create=True)['inode'], inode)

    def test_new_candidate_mounts_target_identity_and_replay_never_allocates_a_replacement(self):
        original = copy.deepcopy(self.record)
        self.updater.prepare_cli_storage(self.record)
        receipt = copy.deepcopy(self.record)
        self.updater.prepare_cli_storage(self.record)
        self.assertEqual(receipt, self.record)
        self.assertEqual(original['source'], self.record['source'])
        mount = self.record['body']['HostConfig']['Mounts'][0]
        self.assertEqual(mount, {'Type': 'bind', 'Source': str(self.root / '.secrets'), 'Target': C.CLI_TARGET,
                                'ReadOnly': False, 'BindOptions': {'Propagation': 'rprivate'}})
        (self.root / '.secrets').rmdir()
        with self.assertRaises(FileNotFoundError): self.updater.prepare_cli_storage(self.record)
        self.assertFalse((self.root / '.secrets').exists())

    def reviewed_group_writable_root(self):
        self.root.chmod(0o775)
        namespace = self.root.parent / 'protected-layout'
        namespace.mkdir(mode=0o700)
        layout = SimpleNamespace(read=mock.Mock(return_value={'verified': True}), namespace=mock.Mock(return_value=namespace))
        self.updater.host = SimpleNamespace(AUTHORITY=SimpleNamespace(LAYOUT=layout))
        self.updater.context = 'fixture-context'
        self.record['daemonId'] = 'fixture-daemon'
        return namespace, layout

    def test_adopted_group_writable_root_uses_protected_cli_storage_without_changing_permissions(self):
        namespace, layout = self.reviewed_group_writable_root()
        self.updater.prepare_cli_storage(self.record)
        source = namespace / '.secrets'
        self.assertEqual(self.record['cliStorage']['source'], str(source))
        self.assertEqual(self.root.stat().st_mode & 0o777, 0o775)
        layout.read.assert_called_with(self.root, 'fixture-daemon', 'fixture-context')
        self.assertFalse((self.root / '.secrets').exists())
        # Docker can create this empty nested mount point while starting the candidate.
        (self.root / '.secrets').mkdir(mode=0o755)
        key = source / 'cli-secret'
        key.write_bytes(os.urandom(32).hex().encode())
        key.chmod(0o600)
        bind = {'Type': 'bind', 'Source': str(source), 'Destination': C.CLI_TARGET, 'RW': True}
        self.updater.require_cli_storage(self.record, candidate={'Mounts': [bind]}, require_key=True)
        self.assertIsNotNone(self.record['cliStorage']['keySha256'])
        self.assertEqual(list((self.root / '.secrets').iterdir()), [])

    def test_group_writable_root_without_positive_layout_leaves_both_key_paths_unallocated(self):
        namespace, layout = self.reviewed_group_writable_root()
        layout.read.return_value = None
        with self.assertRaisesRegex(ValueError, 'verified private bind'):
            self.updater.prepare_cli_storage(self.record)
        self.assertFalse((namespace / '.secrets').exists())
        self.assertFalse((self.root / '.secrets').exists())

    def test_shared_layout_with_adopted_proxy_uses_separate_protected_cli_storage(self):
        namespace, layout = self.reviewed_group_writable_root()
        adoption = C.D.load('orbis-proxy-adoption.py', 'adopted_proxy_cli_test')
        identity = SimpleNamespace(adoption_selected=lambda root: True, adoption_module=lambda: adoption)
        credential_root = namespace.with_name(namespace.name + '-cli-auth')
        with mock.patch.object(C.D, 'load', return_value=identity), \
                mock.patch.object(adoption.L, 'namespace', return_value=namespace):
            upstream = str(adoption.execution_path(self.root))
            self.record['body']['HostConfig']['Mounts'] = [
                {'Type': 'bind', 'Source': upstream, 'Target': '/data/traefik', 'ReadOnly': True},
            ]
            self.updater.prepare_cli_storage(self.record)
            self.updater.proxy_candidate_body(self.record['body'], transform=False)
            self.assertEqual(self.record['cliStorage']['source'], str(credential_root / '.secrets'))
            self.assertEqual(stat.S_IMODE(credential_root.stat().st_mode), 0o700)
            self.assertFalse((namespace / '.secrets').exists())
            illegal = copy.deepcopy(self.record['body'])
            illegal['HostConfig']['Mounts'][1]['Source'] = str(namespace / '.secrets')
            with self.assertRaisesRegex(ValueError, 'exposes protected enrollment or identity'):
                self.updater.proxy_candidate_body(illegal, transform=False)

            # Once the bridge creates a key, the next OTA must reuse that bind.
            key = credential_root / '.secrets' / 'cli-secret'
            key.write_bytes(os.urandom(32).hex().encode())
            key.chmod(0o600)
            observed = C.cli_mounts(self.record['body'])
            self.updater.require_cli_storage(self.record, candidate={'Mounts': observed}, require_key=True)
            next_record = copy.deepcopy(self.record)
            next_record.pop('cliStorage')
            next_record['source']['Mounts'] = observed
            self.updater.prepare_cli_storage(next_record)
            self.updater.proxy_candidate_body(next_record['body'], transform=False)
            self.assertEqual(next_record['cliStorage'], self.record['cliStorage'])
            self.assertEqual(next_record['body'], self.record['body'])
            layout.read.assert_called_with(self.root, 'fixture-daemon', 'fixture-context')

    def test_adopted_group_writable_root_preserves_an_existing_legacy_key_for_review(self):
        namespace, _ = self.reviewed_group_writable_root()
        key = self.key()
        original = key.read_bytes()
        with self.assertRaisesRegex(ValueError, 'Existing CLI authentication storage'):
            self.updater.prepare_cli_storage(self.record)
        self.assertEqual(key.read_bytes(), original)
        self.assertFalse((namespace / '.secrets').exists())

    def test_existing_bind_and_key_survive_both_mount_encodings(self):
        key = self.key()
        digest = C.hashlib.sha256(key.read_bytes()).hexdigest()
        observed = {'Type': 'bind', 'Source': str(key.parent), 'Destination': C.CLI_TARGET, 'RW': True}
        for structured in (False, True):
            with self.subTest(structured=structured):
                record = copy.deepcopy(self.record)
                record['source']['Mounts'] = [observed]
                record['body']['HostConfig'] = ({'Mounts': [{'Type': 'bind', 'Source': str(key.parent), 'Target': C.CLI_TARGET, 'ReadOnly': False}]}
                                               if structured else {'Binds': [str(key.parent) + ':' + C.CLI_TARGET + ':rw']})
                before = copy.deepcopy(record['body'])
                self.updater.prepare_cli_storage(record)
                self.assertEqual(record['body'], before)
                self.assertEqual(record['cliStorage']['keySha256'], digest)
                self.updater.require_cli_storage(record, candidate={'Mounts': [observed]}, require_key=True)
        self.assertEqual(C.hashlib.sha256(key.read_bytes()).hexdigest(), digest)

    def test_success_requires_the_healthy_candidate_key_then_pins_it_across_recovery(self):
        self.updater.prepare_cli_storage(self.record)
        observed = {'Type': 'bind', 'Source': str(self.root / '.secrets'), 'Destination': C.CLI_TARGET, 'RW': True}
        with self.assertRaises(ValueError):
            self.updater.require_cli_storage(self.record, candidate={'Mounts': [observed]}, require_key=True)
        key = self.key()
        self.updater.require_cli_storage(self.record, candidate={'Mounts': [observed]}, require_key=True)
        self.assertIsNotNone(self.record['cliStorage']['keySha256'])
        self.key()
        with self.assertRaises(ValueError): self.updater.require_cli_storage(self.record)
        key.unlink()
        with self.assertRaises(ValueError): self.updater.require_cli_storage(self.record)

    def test_replacement_directory_or_candidate_mount_cannot_pass_the_retained_receipt(self):
        self.updater.prepare_cli_storage(self.record)
        with self.assertRaises(ValueError): self.updater.require_cli_storage(self.record, candidate={'Mounts': []})
        private = self.root / '.secrets'
        private.rename(self.root / 'retained-identity')
        private.mkdir(mode=0o700)
        with self.assertRaises(ValueError): self.updater.require_cli_storage(self.record)

    def test_custom_uid_or_unmapped_rootless_daemon_is_refused_before_allocation(self):
        for changes, security in [({'User': '1000'}, []), ({}, ['name=rootless']), ({}, ['name=userns']),
                                   ({'HostConfig': {'UsernsMode': 'private'}}, [])]:
            with self.subTest(changes=changes, security=security):
                record = copy.deepcopy(self.record)
                record['body'].update(changes)
                self.updater.runtime.reader._object.return_value = {'ID': 'fixture-daemon', 'SecurityOptions': security}
                with self.assertRaises(C.CapabilityError): self.updater.prepare_cli_storage(record)
                self.assertFalse((self.root / '.secrets').exists())

    def test_foreign_sources_shadow_mounts_and_aliases_are_refused_before_allocation(self):
        cases = [({'Type': 'volume', 'Source': 'foreign', 'Destination': C.CLI_TARGET, 'RW': True}),
                 {'Type': 'bind', 'Source': str(self.root / 'foreign'), 'Destination': C.CLI_TARGET, 'RW': True},
                 {'Type': 'bind', 'Source': str(self.root / '.secrets' / 'nested'), 'Destination': '/other', 'RW': True},
                 {'Type': 'bind', 'Source': str(self.root / 'foreign'), 'Destination': C.CLI_TARGET + '/cli-secret', 'RW': True},
                 {'Type': 'bind', 'Source': str(self.root), 'Destination': '/other', 'RW': False}]
        for mount in cases:
            with self.subTest(mount=mount):
                record = copy.deepcopy(self.record)
                record['source']['Mounts'] = [mount]
                with self.assertRaises(ValueError): self.updater.prepare_cli_storage(record)
                self.assertFalse((self.root / '.secrets').exists())


class CoreNetworkTests(unittest.TestCase):
    def setUp(self):
        ControllerUpdateTests.setUp(self)
        # This fixture models persisted replacement, including removed keys;
        # its working record and saved journal are separate objects.
        def save(record):
            self.record = copy.deepcopy(record)
        self.updater.save = save
        self.net = C.CoreNetwork(self.updater)
        self.networks = {}
        self.network_calls = []
        self.lost = None
        self.updater.optional_container = lambda identifier: copy.deepcopy(self.objects.get(identifier))
        self.runtime.engine = self.engine
        change = self.runtime.change
        def start(arguments):
            change(arguments)
            if arguments[0] == 'start':
                for name, endpoint in self.objects[arguments[1]]['NetworkSettings']['Networks'].items():
                    endpoint['NetworkID'] = '7' * 64 if name == C.CORE_NETWORK else 'f' * 64
        self.runtime.change = start

    def engine(self, method, route, body=None, **options):
        if method == 'POST' and route.startswith('/containers/create?name=orbis-controller-probe-'):
            probe = {'Id': '6' * 64, 'Image': 'sha256:' + '2' * 64, 'Config': {'Labels': copy.deepcopy(body['Labels'])},
                     'State': {'Running': False}, 'Mounts': [], 'HostConfig': {'NetworkMode': 'none'}}
            self.objects[probe['Id']] = probe
            return json.dumps({'Id': probe['Id']}).encode()
        if method == 'GET' and route == '/containers/json?all=true':
            return json.dumps([{'Id': raw['Id'], 'NetworkSettings': raw['NetworkSettings']} for raw in self.objects.values()]).encode()
        if method == 'GET' and route.startswith('/containers/'):
            raw = self.objects.get(route.split('/')[2])
            return None if raw is None else json.dumps(raw).encode()
        if method == 'DELETE':
            identifier = route.split('/')[-1]
            name = next(name for name, network in self.networks.items() if network['Id'] == identifier)
            self.networks.pop(name)
            self.network_calls.append(('delete', identifier))
            if self.lost == 'delete': raise RuntimeError('lost network retirement reply')
            if self.lost == 'crash-delete': raise SystemExit('interrupted after network retirement')
            return b''
        if method == 'GET':
            name = route.split('/')[-1]
            network = next((n for n in self.networks.values() if n['Id'] == name or n['Name'] == name), None)
            if network is None and not options.get('allow_missing'): raise ValueError('missing network')
            return None if network is None else json.dumps(network).encode()
        if route == '/networks/create':
            self.networks[C.CORE_NETWORK] = {**copy.deepcopy(body), 'Id': '7' * 64, 'Scope': 'local', 'Options': {}, 'IPAM': {}}
            self.network_calls.append(('create', C.CORE_NETWORK))
            if self.lost == 'create': raise RuntimeError('lost create reply')
            return json.dumps({'Id': '7' * 64}).encode()
        net = C.CORE_NETWORK if route.split('/')[2] == '7' * 64 else 'managed'
        operation = route.split('/')[-1]
        raw = self.objects[body['Container']]
        self.network_calls.append((operation, net, raw['Id']))
        if operation == 'connect':
            raw['NetworkSettings']['Networks'][net] = {**copy.deepcopy(body['EndpointConfig']), 'NetworkID': ''}
        elif operation == 'disconnect':
            self.assertFalse(body['Force'])
            raw['NetworkSettings']['Networks'].pop(net)
        else: raise AssertionError((method, route))
        if self.lost == operation: raise RuntimeError('lost endpoint reply')
        if self.lost == 'crash-' + operation: raise SystemExit('interrupted after endpoint change')
        return b''

    def prepared(self):
        record = self.updater.read()
        self.net.prepare(record)
        return record

    def test_maintenance_command_in_docker_inventory_during_prepare_and_recovery(self):
        responder = {'Id': 'a' * 64, 'Command': 'node -e ' + 'x' * 67922,
                     'NetworkSettings': {'Networks': {'dashboard': {}}}}

        def inventory(method, route, *args, **kwargs):
            raw = self.engine(method, route, *args, **kwargs)
            if route == '/containers/json?all=true':
                return json.dumps([*json.loads(raw), responder]).encode()
            return raw

        self.runtime.engine = inventory
        record = self.prepared()
        self.net.verify(record)
        responder['Command'] = 'x' * (2 * 1024 * 1024 + 1)
        with self.assertRaises(ValueError):
            self.net.verify(record)

    def test_preparation_only_adds_an_isolated_network_and_keeps_peers_and_apps_unchanged(self):
        prior = copy.deepcopy(self.objects)
        record = self.prepared()
        self.assertEqual(self.objects, prior)
        network = self.networks[C.CORE_NETWORK]
        self.assertTrue(network['Internal'])
        self.assertEqual(network['Driver'], 'bridge')
        self.assertEqual(network['Labels']['orbis.managed'], 'true')
        self.assertEqual(network['Labels']['io.orbis.controller-update'], record['nonce'])
        self.assertEqual(record['body']['NetworkingConfig']['EndpointsConfig'][C.CORE_NETWORK], {'Aliases': ['runtipi']})
        self.assertEqual(record['peerDefinitions'], self.record['peerDefinitions'])
        self.net.prepare(record)
        self.assertEqual(self.network_calls, [('create', C.CORE_NETWORK)])

    def already_isolated_source(self, creation_modes=None):
        source = self.objects['1' * 64]
        source['NetworkSettings']['Networks'][C.CORE_NETWORK] = {'NetworkID': '7' * 64, 'Aliases': ['runtipi', 'operator-core']}
        self.record['source'] = copy.deepcopy(source)
        self.record['sourceDefinition'] = self.runtime.definition(source)
        self.record['body']['NetworkingConfig']['EndpointsConfig'][C.CORE_NETWORK] = {'Aliases': ['runtipi', 'operator-core']}
        for name, peer in self.record['peers'].items():
            raw = self.objects[peer['Id']]
            raw['HostConfig']['NetworkMode'] = (creation_modes or {}).get(name, C.CORE_NETWORK)
            raw['NetworkSettings']['Networks'] = {C.CORE_NETWORK: {'NetworkID': '7' * 64, 'Aliases': [name]}}
            self.record['peers'][name] = copy.deepcopy(raw)
            self.record['peerDefinitions'][name] = self.runtime.definition(raw)
        self.networks[C.CORE_NETWORK] = {'Name': C.CORE_NETWORK, 'Id': '7' * 64, 'Scope': 'local', 'Driver': 'bridge',
                                         'Internal': True, 'Labels': {'orbis.managed': 'true'}, 'Options': {}}

    def test_already_isolated_source_reuses_its_exact_network_and_preserves_custom_aliases(self):
        self.already_isolated_source()
        record = self.prepared()
        self.net.move(record, 'target')
        self.net.move(record, 'source')
        self.assertEqual(self.network_calls, [])
        self.assertEqual(record['body']['NetworkingConfig']['EndpointsConfig'][C.CORE_NETWORK]['Aliases'], ['runtipi', 'operator-core'])

    def test_existing_internal_bridge_with_loopback_binding_is_pinned_and_reused(self):
        self.already_isolated_source()
        network = self.networks[C.CORE_NETWORK]
        network['Options'] = {'com.docker.network.bridge.host_binding_ipv4': '127.0.0.1'}
        record = self.prepared()
        self.net.move(record, 'target')
        self.net.move(record, 'source')
        self.assertEqual(self.network_calls, [])
        network['Options'] = {}
        with self.assertRaisesRegex(ValueError, 'definition changed'):
            self.net.verify(record)

    def test_loopback_does_not_exempt_other_bridge_options_or_weaken_isolation(self):
        self.already_isolated_source()
        binding = 'com.docker.network.bridge.host_binding_ipv4'
        network = self.networks[C.CORE_NETWORK]
        network['Options'] = {binding: '127.0.0.1'}
        for change in ({'Options': {binding: '0.0.0.0'}}, {'Options': {binding: '192.0.2.1'}},
                       {'Options': {binding: '127.0.0.1', 'extra': 'true'}}, {'Options': []},
                       {'Internal': False}, {'Ingress': True}, {'Driver': 'overlay'}, {'Scope': 'swarm'}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.net.definition({**network, **change})

    def test_repeat_upgrade_accepts_unchanged_historical_shared_creation_modes(self):
        original = copy.deepcopy(self.record)
        # Docker can retain either the original mode name or its resolved ID.
        original['peers']['runtipi-queue']['HostConfig']['NetworkMode'] = 'f' * 64
        queue = self.objects[original['peers']['runtipi-queue']['Id']]
        queue['HostConfig']['NetworkMode'] = 'f' * 64
        original['peerDefinitions']['runtipi-queue'] = self.runtime.definition(queue)
        self.record = copy.deepcopy(original)
        first = self.prepared()
        self.net.move(first, 'target')
        modes = {}
        for name, peer in first['peers'].items():
            self.runtime.change(['start', peer['Id']])
            raw = self.objects[peer['Id']]
            self.assertEqual(set(raw['NetworkSettings']['Networks']), {C.CORE_NETWORK})
            modes[name] = raw['HostConfig']['NetworkMode']
        self.assertEqual(modes, {'runtipi-db': 'managed', 'runtipi-queue': 'f' * 64})
        self.record = copy.deepcopy(original)
        self.already_isolated_source(modes)
        self.record['body']['Labels']['traefik.docker.network'] = 'managed'
        previous_calls = list(self.network_calls)
        second = self.prepared()
        self.net.move(second, 'target')
        self.net.move(second, 'source')
        self.assertEqual(self.network_calls, previous_calls)
        self.assertEqual(second['coreNetwork']['peers'], {name: [C.CORE_NETWORK] for name in modes})
        self.assertEqual({name: self.objects[peer['Id']]['HostConfig']['NetworkMode']
                          for name, peer in second['peers'].items()}, modes)

    def test_historical_shared_creation_mode_requires_reviewed_candidate_and_live_private_endpoint(self):
        self.already_isolated_source({'runtipi-db': 'managed', 'runtipi-queue': 'f' * 64})
        self.record['body']['Labels']['traefik.docker.network'] = 'managed'
        before = copy.deepcopy(self.record)
        live_before = copy.deepcopy(self.objects)
        for drift in ('unrelated-mode', 'proxy-id', 'candidate-label', 'candidate-endpoints',
                      'saved-public-endpoint', 'live-private-id', 'live-public-endpoint', 'live-mode'):
            with self.subTest(drift=drift):
                record = copy.deepcopy(before)
                self.objects = copy.deepcopy(live_before)
                peer = record['peers']['runtipi-db']
                live = self.objects[peer['Id']]
                if drift == 'unrelated-mode':
                    peer['HostConfig']['NetworkMode'] = 'bridge'
                elif drift == 'proxy-id':
                    record['proxy']['NetworkSettings']['Networks']['managed']['NetworkID'] = '0' * 64
                elif drift == 'candidate-label':
                    record['body']['Labels'].pop('traefik.docker.network')
                elif drift == 'candidate-endpoints':
                    record['body']['NetworkingConfig']['EndpointsConfig']['other'] = {}
                elif drift == 'saved-public-endpoint':
                    peer['NetworkSettings']['Networks']['managed'] = {'NetworkID': 'f' * 64}
                elif drift == 'live-private-id':
                    live['NetworkSettings']['Networks'][C.CORE_NETWORK]['NetworkID'] = '0' * 64
                elif drift == 'live-public-endpoint':
                    live['NetworkSettings']['Networks']['managed'] = {'NetworkID': 'f' * 64}
                else:
                    live['HostConfig']['NetworkMode'] = 'bridge'
                with self.assertRaises(C.CapabilityError):
                    self.net.prepare(record)
                self.assertNotIn('coreNetwork', record)
                self.assertEqual(self.network_calls, [])

    def test_rollback_reuses_reviewed_source_aliases_static_address_and_endpoint_options(self):
        prior = self.objects['4' * 64]
        endpoint = prior['NetworkSettings']['Networks']['managed']
        endpoint.update(Aliases=['runtipi-db', 'operator-db'], IPAMConfig={'IPv4Address': '192.0.2.31'}, DriverOpts={'fixture': 'preserved'})
        self.record['peers']['runtipi-db'] = copy.deepcopy(prior)
        self.record['peerDefinitions']['runtipi-db'] = self.runtime.definition(prior)
        record = self.prepared()
        self.net.move(record, 'target')
        target = self.objects[prior['Id']]['NetworkSettings']['Networks'][C.CORE_NETWORK]
        self.assertEqual(target['Aliases'], ['operator-db', 'runtipi-db'])
        self.assertNotIn('IPAMConfig', target)
        self.net.move(record, 'source')
        restored = self.objects[prior['Id']]['NetworkSettings']['Networks']['managed']
        self.assertEqual(restored['IPAMConfig'], endpoint['IPAMConfig'])
        self.assertEqual(restored['DriverOpts'], endpoint['DriverOpts'])
        self.assertEqual(restored['Aliases'], endpoint['Aliases'])

    def test_daemon_drift_or_peer_topology_change_blocks_network_creation(self):
        for change in ('daemon', 'peer'):
            with self.subTest(change=change):
                self.setUp()
                if change == 'daemon': self.runtime.reader._object.return_value = {'ID': 'other-daemon'}
                else: self.objects['4' * 64]['NetworkSettings']['Networks']['unreviewed'] = {'NetworkID': '8' * 64}
                with self.assertRaises(ValueError): self.net.prepare(self.updater.read())
                self.assertEqual(self.network_calls, [])

    def test_public_prepare_keeps_the_original_legacy_network_review_across_lost_creation_reply(self):
        self.record.pop('candidateId')
        review = {'storage': {'backupScope': C.SCOPE}}
        self.record['checkpoint'] = review
        self.updater.lookup = mock.Mock(side_effect=ValueError('missing'))
        output = io.BytesIO()
        payload = json.dumps(C.NETWORK_CAPABILITY).encode()
        with tarfile.open(fileobj=output, mode='w:') as archive:
            entry = tarfile.TarInfo('controller-overlay-capability.json')
            entry.size = len(payload)
            archive.addfile(entry, io.BytesIO(payload))
        self.runtime.bounded_output = mock.Mock(return_value=output.getvalue())
        original = [{'id': 'f' * 64, 'preservedEndpoints': ['3' * 64]}]
        def networks(updater, record):
            self.assertNotIn(C.CORE_NETWORK, self.networks)
            return copy.deepcopy(original)
        with mock.patch.object(self.updater, 'prepare_cli_storage') as cli, \
                mock.patch.object(C.BOOTSTRAP, 'probe', return_value={'profile': C.BOOTSTRAP.LEGACY}), \
                mock.patch.object(C.BOOTSTRAP, 'preserved_networks', side_effect=networks) as prior:
            self.lost = 'create'
            with self.assertRaises(RuntimeError): self.updater.prepare(review)
            self.assertEqual(self.record['sourceBootstrapNetworks'], original)
            self.lost = None
            prepared = self.updater.prepare(review)
            self.assertEqual(prepared['phase'], 'prepared')
            self.assertEqual(prepared['sourceBootstrapNetworks'], original)
            self.assertEqual(prior.call_count, 1)
            self.assertEqual(cli.call_count, 2)
        self.assertEqual(sum(event[0] == 'create' for event in self.network_calls), 1)

    def test_lost_create_reply_reuses_only_the_same_journaled_network(self):
        self.lost = 'create'
        with self.assertRaises(RuntimeError): self.net.prepare(self.updater.read())
        self.assertIsNone(self.record['coreNetwork']['id'])
        self.lost = None
        record = self.updater.read()
        self.net.prepare(record)
        self.net.verify(record)
        self.assertEqual(len(self.network_calls), 1)

    def test_foreign_network_or_changed_network_definition_is_preserved_and_refused(self):
        network = {'Name': C.CORE_NETWORK, 'Id': '7' * 64, 'Scope': 'local', 'Driver': 'bridge', 'Internal': True, 'Labels': {}}
        self.networks[C.CORE_NETWORK] = copy.deepcopy(network)
        with self.assertRaises(ValueError): self.net.prepare(self.updater.read())
        self.assertEqual(self.networks[C.CORE_NETWORK], network)
        self.assertEqual(self.network_calls, [])
        self.networks.clear()
        record = self.prepared()
        self.networks[C.CORE_NETWORK]['Internal'] = False
        with self.assertRaises(ValueError): self.net.verify(record)

    def test_forward_endpoint_changes_and_rollback_preserve_every_peer_config_mount_and_id(self):
        record = self.prepared()
        before = copy.deepcopy(self.objects)
        self.net.move(record, 'target')
        self.assertIsNone(record['coreNetwork']['active'])
        for name, peer in record['peers'].items():
            raw = self.objects[peer['Id']]
            self.assertEqual(set(raw['NetworkSettings']['Networks']), {C.CORE_NETWORK})
            self.assertEqual(raw['Config'], before[raw['Id']]['Config'])
            self.assertEqual(raw['HostConfig'], before[raw['Id']]['HostConfig'])
            self.assertEqual(raw['Mounts'], before[raw['Id']]['Mounts'])
            self.assertEqual(raw['NetworkSettings']['Networks'][C.CORE_NETWORK]['Aliases'], [name])
        self.net.move(record, 'source')
        for peer in record['peers'].values(): self.assertEqual(set(self.objects[peer['Id']]['NetworkSettings']['Networks']), {'managed'})
        self.assertEqual(self.objects['3' * 64], before['3' * 64])
        self.assertEqual(record['peerDefinitions'], self.record['peerDefinitions'])

    def test_lost_connect_and_disconnect_replies_are_observed_without_repeating_effects(self):
        for operation in ('connect', 'disconnect'):
            with self.subTest(operation=operation):
                self.setUp()
                record = self.prepared()
                self.lost = operation
                self.net.move(record, 'target')
                self.assertEqual(len([event for event in self.network_calls if event[0] == 'connect']), 2)
                self.assertEqual(len([event for event in self.network_calls if event[0] == 'disconnect']), 2)
                self.net.verify(record)

    def test_interrupted_effect_replay_does_not_repeat_connection_or_force_forward_after_abort(self):
        for destination in ('target', 'source'):
            with self.subTest(destination=destination):
                self.setUp()
                record = self.prepared()
                self.lost = 'crash-connect'
                with self.assertRaises(SystemExit): self.net.move(record, 'target')
                self.assertIsNotNone(self.record['coreNetwork']['active'])
                self.lost = None
                record = self.updater.read()
                self.net.move(record, destination)
                expected = {C.CORE_NETWORK} if destination == 'target' else {'managed'}
                for peer in record['peers'].values():
                    self.assertEqual(set(self.objects[peer['Id']]['NetworkSettings']['Networks']), expected)
                first_peer = record['peers']['runtipi-db']['Id']
                self.assertEqual(sum(event == ('connect', C.CORE_NETWORK, first_peer) for event in self.network_calls), 1)
                self.assertIsNone(record['coreNetwork']['active'])

    def test_running_or_restart_enabled_controllers_and_peers_cannot_change_endpoints(self):
        for identifier, field in [('1' * 64, 'running'), ('2' * 64, 'running'), ('4' * 64, 'running'), ('5' * 64, 'restart')]:
            with self.subTest(identifier=identifier, field=field):
                self.setUp()
                record = self.prepared()
                if field == 'running': self.objects[identifier]['State']['Running'] = True
                else: self.objects[identifier]['HostConfig']['RestartPolicy']['Name'] = 'always'
                with self.assertRaises(ValueError): self.net.move(record, 'target')
                self.assertEqual(len(self.network_calls), 1)

    def test_legacy_rollback_retires_only_its_empty_new_network_before_original_startup(self):
        record = self.prepared()
        record['sourceBootstrapProfile'] = {'profile': C.BOOTSTRAP.LEGACY}
        self.net.move(record, 'target')
        self.net.move(record, 'source')
        self.net.retire_for_legacy_rollback(record)
        self.assertEqual(record['coreNetwork']['retirement'], 'complete')
        self.assertNotIn(C.CORE_NETWORK, self.networks)
        self.net.verify(record)
        before = list(self.network_calls)
        self.net.retire_for_legacy_rollback(record)
        self.assertEqual(self.network_calls, before)
        with self.assertRaises(ValueError): self.net.move(record, 'target')
        with self.assertRaises(ValueError): self.net.prepare(record)

    def test_lost_or_interrupted_legacy_network_retirement_reconciles_exact_absence(self):
        for loss in ('delete', 'crash-delete'):
            with self.subTest(loss=loss):
                self.setUp()
                record = self.prepared()
                record['sourceBootstrapProfile'] = {'profile': C.BOOTSTRAP.LEGACY}
                self.updater.save(record)
                self.lost = loss
                if loss == 'crash-delete':
                    with self.assertRaises(SystemExit): self.net.retire_for_legacy_rollback(record)
                    self.assertEqual(self.record['coreNetwork']['retirement'], 'intent')
                    record = self.updater.read()
                    self.lost = None
                    self.net.retire_for_legacy_rollback(record)
                else: self.net.retire_for_legacy_rollback(record)
                self.assertEqual(record['coreNetwork']['retirement'], 'complete')
                self.assertEqual(sum(event[0] == 'delete' for event in self.network_calls), 1)

    def test_unexpected_network_absence_and_attached_container_block_legacy_retirement(self):
        record = self.prepared()
        record['sourceBootstrapProfile'] = {'profile': C.BOOTSTRAP.LEGACY}
        network = self.networks.pop(C.CORE_NETWORK)
        with self.assertRaises(ValueError): self.net.retire_for_legacy_rollback(record)
        self.networks[C.CORE_NETWORK] = network
        self.objects['2' * 64]['NetworkSettings']['Networks'][C.CORE_NETWORK] = {'NetworkID': '7' * 64}
        with self.assertRaises(ValueError): self.net.retire_for_legacy_rollback(record)
        self.assertIn(C.CORE_NETWORK, self.networks)
        self.assertNotEqual(record['coreNetwork']['retirement'], 'complete')

    def test_foreign_stopped_and_running_members_are_rejected(self):
        record = self.prepared()
        for running in (False, True):
            raw = copy.deepcopy(self.objects['2' * 64])
            raw.update(Id='8' * 64, Name='/unrelated')
            raw['State']['Running'] = running
            raw['NetworkSettings']['Networks'] = {C.CORE_NETWORK: {'NetworkID': '7' * 64}}
            self.objects[raw['Id']] = raw
            with self.assertRaisesRegex(ValueError, 'unrelated'): self.net.verify(record)
            self.objects.pop(raw['Id'])

    def reconstructed_source(self):
        self.already_isolated_source()
        original_policy = {'Name': 'unless-stopped', 'MaximumRetryCount': 0}
        self.record['source']['HostConfig']['RestartPolicy'] = original_policy
        self.objects['1' * 64]['HostConfig']['RestartPolicy'] = original_policy
        record = self.prepared()
        self.net.move(record, 'target')
        self.updater.plan_source_reconstruction(record)
        retirement = record['sourceRetirement']
        body = retirement['body']
        raw = self.objects.pop(record['source']['Id'])
        raw.update(Id='8' * 64, Name='/runtipi', HostConfig=copy.deepcopy(body['HostConfig']),
                   Config=copy.deepcopy(record['source']['Config']))
        raw['Config']['Labels'] = copy.deepcopy(body['Labels'])
        raw['State'].update(Running=False, Status='created', StartedAt='0001-01-01T00:00:00Z')
        raw['NetworkSettings']['Networks'][C.CORE_NETWORK]['NetworkID'] = ''
        retirement.update(phase='reconstructed', reconstructionId=raw['Id'],
                          reconstructionDefinition=self.runtime.definition(raw), checkpointManifestSha256='9' * 64)
        self.objects[raw['Id']] = raw
        self.objects.pop(record['candidateId'])
        record.update(phase='rolling-back', candidateRetirementIntent=True)
        return record, raw

    def test_protected_reconstruction_is_allowed_before_restore_and_after_original_start(self):
        record, raw = self.reconstructed_source()
        before = copy.deepcopy(record)
        self.net.verify(record)
        self.assertEqual(record, before)
        self.net.move(record, 'source')
        self.assertEqual(record['coreNetwork']['goal'], 'source')
        self.assertEqual(self.network_calls, [])
        record['sourceRetirement']['phase'] = 'restored'
        self.runtime.change(['start', raw['Id']])
        raw['HostConfig']['RestartPolicy'] = record['source']['HostConfig']['RestartPolicy']
        self.net.verify(record)

    def test_reconstruction_requires_protected_receipt_definition_policy_and_endpoints(self):
        record, source = self.reconstructed_source()
        mutations = {
            'unrecorded': lambda receipt, raw: receipt.pop('reconstructionId'),
            'no-checkpoint': lambda receipt, raw: receipt.pop('checkpointManifestSha256'),
            'invalid-checkpoint': lambda receipt, raw: receipt.update(checkpointManifestSha256='invalid'),
            'not-reconstructed': lambda receipt, raw: receipt.update(phase='reconstructing'),
            'body-hash': lambda receipt, raw: receipt.update(bodySha256='a' * 64),
            'definition': lambda receipt, raw: receipt.update(reconstructionDefinition='a' * 64),
            'image': lambda receipt, raw: raw.update(Image='sha256:' + 'a' * 64),
            'name': lambda receipt, raw: raw.update(Name='/another'),
            'alias': lambda receipt, raw: raw['NetworkSettings']['Networks'][C.CORE_NETWORK]['Aliases'].append('unreviewed'),
            'network-id': lambda receipt, raw: raw['NetworkSettings']['Networks'][C.CORE_NETWORK].update(NetworkID='a' * 64),
            'policy': lambda receipt, raw: raw['HostConfig'].update(RestartPolicy={'Name': 'always', 'MaximumRetryCount': 0}),
            'running-before-restore': lambda receipt, raw: raw['State'].update(Running=True, Status='running'),
        }
        for label, mutate in mutations.items():
            with self.subTest(label=label):
                attempted, raw = copy.deepcopy(record), copy.deepcopy(source)
                mutate(attempted['sourceRetirement'], raw)
                self.objects[raw['Id']] = raw
                with self.assertRaises(ValueError):
                    self.net.verify(attempted)
        self.objects[source['Id']] = source
        self.objects[record['source']['Id']] = record['source']
        with self.assertRaisesRegex(ValueError, 'custody'):
            self.net.verify(record)

    def test_peer_drift_and_extra_aliases_or_networks_never_become_a_new_baseline(self):
        record = self.prepared()
        self.net.move(record, 'target')
        peer = self.objects['4' * 64]
        before = copy.deepcopy(peer)
        for field in ('environment', 'alias', 'network', 'address'):
            with self.subTest(field=field):
                self.objects['4' * 64] = copy.deepcopy(before)
                peer = self.objects['4' * 64]
                if field == 'environment': peer['Config']['Env'].append('UNREVIEWED=1')
                elif field == 'alias': peer['NetworkSettings']['Networks'][C.CORE_NETWORK]['Aliases'].append('other')
                elif field == 'network': peer['NetworkSettings']['Networks']['foreign'] = {'NetworkID': '9' * 64}
                else: peer['NetworkSettings']['Networks'][C.CORE_NETWORK]['IPAMConfig'] = {'IPv4Address': '192.0.2.99'}
                with self.assertRaises(ValueError): self.net.verify(record)
                self.assertEqual(record['peerDefinitions'], self.record['peerDefinitions'])

    def test_completed_topology_is_idempotent_even_when_the_healthy_controller_and_peers_are_running(self):
        record = self.prepared()
        self.net.move(record, 'target')
        for identifier in ('2' * 64, '4' * 64, '5' * 64): self.runtime.change(['start', identifier])
        before = list(self.network_calls)
        self.net.move(record, 'target')
        self.assertEqual(self.network_calls, before)

    def test_actual_replacement_and_rollback_functions_use_the_protected_network_transition(self):
        record = self.prepared()
        candidate = self.objects['2' * 64]
        candidate['NetworkSettings']['Networks'][C.CORE_NETWORK] = {'NetworkID': '7' * 64, 'Aliases': ['runtipi']}
        record['candidateDefinition'] = self.runtime.definition(candidate)
        self.updater.save(record)
        self.updater.start_target()
        self.assertEqual(self.record['phase'], 'active')
        self.assertEqual(self.record['coreNetwork']['goal'], 'target')
        self.assertEqual(self.objects['3' * 64]['Name'], '/runtipi-reverse-proxy')
        self.updater.stop_for_rollback()
        self.assertEqual(self.record['coreNetwork']['goal'], 'source')
        self.updater.start_original()
        self.assertEqual(self.record['phase'], 'rolled-back')
        self.assertTrue(self.objects['1' * 64]['State']['Running'])
        self.assertEqual(set(self.objects['4' * 64]['NetworkSettings']['Networks']), {'managed'})


class DedicatedSourceReconstructionTests(unittest.TestCase):
    def setUp(self):
        ControllerUpdateTests.setUp(self)
        source = self.objects['1' * 64]
        mount = {'Type': 'bind', 'Source': '/verified/reset/data', 'Target': C.RESET.TARGET,
                 'ReadOnly': False, 'BindOptions': {'Propagation': 'rprivate'}}
        source['HostConfig']['Mounts'] = [mount]
        source['Mounts'] = [{'Type': 'bind', 'Source': mount['Source'], 'Destination': C.RESET.TARGET,
                             'RW': True, 'Propagation': 'rprivate'}]
        source['Config']['Hostname'] = source['Id'][:12]
        source['Config']['Env'] = ['ORBIS_CONTROLLER_PRESERVE_NETWORK_ACCESS=1']
        source['NetworkSettings']['Networks']['managed']['Aliases'] = ['runtipi', source['Id'][:12]]
        self.record['source'] = copy.deepcopy(source)
        self.record['sourceDefinition'] = self.runtime.definition(source)
        self.record['body'] = {**copy.deepcopy(source['Config']), 'Image': 'sha256:' + '2' * 64,
            'HostConfig': copy.deepcopy(source['HostConfig']),
            'NetworkingConfig': {'EndpointsConfig': {'managed': {'Aliases': ['runtipi']}}}}
        self.record['body'].pop('Hostname', None)
        self.record['controllerResetMount'] = {'schema': C.RESET_POLICY_V2,
            'binding': {'schema': C.RESET.SCHEMA_V4, 'path': mount['Source']}, 'sourceMount': 'present', 'journal': {'state': 'empty'}}
        self.record['checkpoint'] = {'journal': '/fixture/checkpoint.json', 'storage': {'resources': []}}
        self.record.pop('candidateId')
        self.record.pop('candidateDefinition')
        del self.objects['2' * 64]
        self.runtime.inspect = lambda identifier: copy.deepcopy(self.objects.get(identifier)) or self.missing()
        self.updater.snapshot = Path('/fixture/snapshot')
        self.updater.path = Path('/fixture/authority')
        self.updater.plan_source_reconstruction(self.record)
        self.manifest = {'plan': self.record['checkpoint']['storage'], 'copies': []}
        self.updater.require_reset_excluded = mock.Mock()
        self.writer_counts = []
        def isolation(record, candidate=None):
            writers = [item['Id'] for item in self.objects.values() if any(m.get('Destination') == C.RESET.TARGET and m.get('RW') for m in item['Mounts'])]
            self.writer_counts.append(len(writers))
            if len(writers) > 1: raise AssertionError('Concurrent reset authority writers')
        self.updater.require_reset_mount = isolation
        self.updater.lookup = lambda name: copy.deepcopy(next((item for item in self.objects.values() if item['Name'] == '/' + name), None)) or self.missing()
        def engine(method, route, body=None, **kwargs):
            if method == 'GET':
                identifier = route.split('/')[2]
                item = self.objects.get(identifier)
                return None if item is None else json.dumps(item).encode()
            self.assertEqual(method, 'POST')
            name = route.split('name=')[1]
            number = 6 if 'source-image' in name else 7 if 'reconstructed' in name else 2
            identifier = str(number) * 64
            config = {key: copy.deepcopy(value) for key, value in body.items() if key not in {'HostConfig', 'NetworkingConfig'}}
            config.setdefault('Env', [])
            config.setdefault('Labels', {})
            config.setdefault('Hostname', identifier[:12])
            host = copy.deepcopy(body['HostConfig'])
            host.setdefault('Binds', [])
            host.setdefault('RestartPolicy', {'Name': 'no', 'MaximumRetryCount': 0})
            mounts = [{'Type': 'bind', 'Source': m['Source'], 'Destination': m['Target'], 'RW': not m.get('ReadOnly', False),
                       'Propagation': m.get('BindOptions', {}).get('Propagation', 'rprivate')} for m in host.get('Mounts', [])]
            networks = {network: {'NetworkID': 'f' * 64, 'Aliases': [*endpoint.get('Aliases', []), name, identifier[:12]],
                                 'DNSNames': [*endpoint.get('Aliases', []), name, identifier[:12]]}
                        for network, endpoint in body.get('NetworkingConfig', {}).get('EndpointsConfig', {'none': {}}).items()}
            self.objects[identifier] = {'Id': identifier, 'Name': '/' + name, 'Image': body['Image'], 'Config': config,
                'HostConfig': host, 'Mounts': mounts, 'NetworkSettings': {'Networks': networks},
                'State': {'Running': False, 'Status': 'created', 'StartedAt': '0001-01-01T00:00:00Z', 'Health': {'Status': 'healthy'}}}
            isolation(self.record)
            self.calls.append(['create', identifier, name])
            return json.dumps({'Id': identifier}).encode()
        self.runtime.engine = engine
        self.runtime.reader._object.side_effect = lambda args: {'Id': self.record['source']['Image'], 'Config': {}} if args[0] == 'image' else {'ID': 'fixture-daemon'}
        self.records = mock.patch.object(C.TOOLS, 'read_record', side_effect=lambda *args: {'stage': 'ready', 'review': self.record['checkpoint'],
            'backupFingerprint': C.TOOLS.APPS.digest(self.manifest)})
        self.manifests = mock.patch.object(C.TOOLS.STORAGE, 'verified_manifest', side_effect=lambda *args: copy.deepcopy(self.manifest))
        self.records.start(); self.manifests.start()
        self.addCleanup(self.records.stop); self.addCleanup(self.manifests.stop)

    def missing(self):
        raise ValueError('missing')

    def enable_source_bootstrap(self, preserve='0'):
        source = self.objects['1' * 64]
        source['Config']['Env'] = ['CUSTOM=keep'] + ([C.PRESERVE_ENV + '=' + preserve] if preserve is not None else [])
        self.record['source'] = copy.deepcopy(source)
        self.record['sourceDefinition'] = self.runtime.definition(source)
        self.record['current'] = {'commit': 'c' * 40, 'digest': source['Image']}
        self.updater.plan_source_reconstruction(self.record)
        proof = {'schema': C.BOOTSTRAP.SCHEMA, 'profile': C.BOOTSTRAP.CAPABLE,
                 'codeSha256': 'd' * 64, 'observedAt': 1800000000000}
        with mock.patch.object(C.BOOTSTRAP, 'probe', return_value=proof):
            self.updater.review_source_bootstrap(self.record)
        return copy.deepcopy(source)

    def test_capable_env_zero_reviews_only_reconstruction_environment_without_changing_original(self):
        original = self.enable_source_bootstrap()
        expected = ['CUSTOM=keep', 'ORBIS_CONTROLLER_PRESERVE_NETWORK_ACCESS=1']
        source = self.updater.bootstrap_source(self.record, 'review')
        self.assertEqual(source['Config']['Env'], expected)
        self.assertEqual(self.objects[original['Id']], original)
        self.assertEqual(self.record['source'], original)
        self.assertEqual(self.record['sourceRetirement']['body']['Env'], expected)
        body = copy.deepcopy(self.record['sourceRetirement']['body'])
        body['Env'] = original['Config']['Env']
        self.assertEqual(body, self.updater.source_reconstruction_body(self.record))
        self.assertEqual(self.record['sourceBootstrapEnablement']['publication'], self.record['current'])
        self.assertFalse(self.calls)

    def test_capable_source_missing_flag_uses_only_the_recorded_reconstruction_enablement(self):
        original = self.enable_source_bootstrap(preserve=None)
        self.assertEqual(self.objects[original['Id']]['Config']['Env'], ['CUSTOM=keep'])
        self.assertEqual(self.updater.bootstrap_source(self.record, 'review')['Config']['Env'],
                         ['CUSTOM=keep', 'ORBIS_CONTROLLER_PRESERVE_NETWORK_ACCESS=1'])
        self.assertFalse(self.calls)

    def test_enablement_proof_failure_never_retains_image_retires_or_starts_source(self):
        self.enable_source_bootstrap()
        self.record.pop('sourceBootstrapProfile')
        self.record['sourceBootstrapEnablement'].pop('profileSha256')
        with mock.patch.object(C.BOOTSTRAP, 'probe', side_effect=C.BOOTSTRAP.fail()):
            with self.assertRaises(C.BOOTSTRAP.SourceBootstrapError):
                self.updater.review_source_bootstrap(self.record)
        with self.assertRaises(C.BOOTSTRAP.SourceBootstrapError):
            self.updater.retain_source_image(self.record)
        self.assertFalse(self.calls)
        self.assertEqual(set(self.objects), {'1' * 64, '3' * 64, '4' * 64, '5' * 64})
        self.assertEqual(self.objects['1' * 64]['Config']['Env'][-1], 'ORBIS_CONTROLLER_PRESERVE_NETWORK_ACCESS=0')

    def test_enablement_rejects_intent_proof_publication_and_policy_tampering(self):
        self.enable_source_bootstrap()
        accepted = copy.deepcopy(self.record)
        def change_environment(record):
            retirement = record['sourceRetirement']
            retirement['body']['Env'] = ['CUSTOM=changed', 'ORBIS_CONTROLLER_PRESERVE_NETWORK_ACCESS=1']
            retirement['bodySha256'] = C.hashlib.sha256(self.updater.P.canonical(retirement['body'])).hexdigest()
        changes = [change_environment,
            lambda record: record['sourceBootstrapProfile'].update(codeSha256='e' * 64),
            lambda record: record['sourceBootstrapEnablement'].update(startupEnvSha256='e' * 64),
            lambda record: record['current'].update(commit='e' * 40),
            lambda record: record.pop('sourceBootstrapEnablement')]
        for index, change in enumerate(changes):
            record = copy.deepcopy(accepted)
            change(record)
            with self.subTest(change=index):
                with self.assertRaises(C.BOOTSTRAP.SourceBootstrapError): self.updater.validate_retirement(record)
        self.assertFalse(self.calls)

    def test_enablement_held_rollback_retires_and_reconstructs_before_any_source_restart(self):
        original = self.enable_source_bootstrap()
        with self.assertRaises(C.BOOTSTRAP.SourceBootstrapError): self.updater.start_original()
        self.updater.stop_for_rollback()
        self.assertNotIn(original['Id'], self.objects)
        self.assertEqual(self.objects['7' * 64]['Config']['Env'], ['CUSTOM=keep', 'ORBIS_CONTROLLER_PRESERVE_NETWORK_ACCESS=1'])
        self.assertFalse(self.objects['7' * 64]['State']['Running'])
        self.assertIn('checkpointManifestSha256', self.record['sourceRetirement'])
        self.assertEqual(self.record['source'], original)
        self.updater.start_original()
        self.assertIn(['start', '7' * 64], self.calls)
        self.assertNotIn(['start', original['Id']], self.calls)
        self.assertEqual(max(self.writer_counts), 1)

    def test_enablement_checkpoint_failure_keeps_original_stopped_without_reconstruction(self):
        self.enable_source_bootstrap()
        with mock.patch.object(C.TOOLS, 'read_record', return_value={'stage': 'snapshotting'}):
            with self.assertRaisesRegex(ValueError, 'durable checkpoint'): self.updater.stop_for_rollback()
        self.assertIn('1' * 64, self.objects)
        self.assertNotIn('7' * 64, self.objects)
        self.assertNotIn(['rm', '1' * 64], self.calls)
        self.assertFalse(any(call[0] == 'start' for call in self.calls))

    def test_enablement_failed_candidate_rollback_proves_actual_reconstructed_env(self):
        original = self.enable_source_bootstrap()
        self.updater.healthy = mock.Mock(side_effect=RuntimeError('candidate health failed'))
        with self.assertRaisesRegex(RuntimeError, 'candidate health failed'): self.updater.start_target()
        self.updater.stop_for_rollback()
        self.assertNotIn('2' * 64, self.objects)
        def probe(updater, record, phase):
            actual = updater.bootstrap_source(record, phase)
            self.assertEqual(actual['Id'], '7' * 64)
            self.assertEqual(actual['Image'], original['Image'])
            self.assertEqual(actual['Config']['Env'][-1], 'ORBIS_CONTROLLER_PRESERVE_NETWORK_ACCESS=1')
            self.assertEqual(record['source'], original)
            return record['sourceBootstrapProfile']
        with mock.patch.object(C.BOOTSTRAP, 'probe', side_effect=probe):
            C.ControllerUpdate.verify_source_bootstrap(self.updater)
        self.assertEqual(max(self.writer_counts), 1)

    def test_enablement_lost_held_retirement_and_reconstruction_replies_are_reconciled(self):
        self.enable_source_bootstrap()
        change = self.runtime.change
        def lost_remove(arguments):
            change(arguments)
            if arguments == ['rm', '1' * 64]: raise RuntimeError('remove reply lost')
        self.runtime.change = lost_remove
        with self.assertRaisesRegex(RuntimeError, 'remove reply lost'): self.updater.stop_for_rollback()
        self.runtime.change = change
        engine = self.runtime.engine
        def lost_create(method, route, body=None, **kwargs):
            result = engine(method, route, body, **kwargs)
            if method == 'POST' and 'reconstructed' in route: raise RuntimeError('create reply lost')
            return result
        self.runtime.engine = lost_create
        with self.assertRaisesRegex(RuntimeError, 'create reply lost'): self.updater.stop_for_rollback()
        self.runtime.engine = engine
        self.updater.stop_for_rollback()
        self.assertEqual(self.record['sourceRetirement']['reconstructionId'], '7' * 64)
        self.assertEqual(self.objects['7' * 64]['Config']['Env'][-1], 'ORBIS_CONTROLLER_PRESERVE_NETWORK_ACCESS=1')
        self.assertEqual(sum(call[:2] == ['create', '7' * 64] for call in self.calls), 1)
        self.assertEqual(max(self.writer_counts), 1)

    def test_enablement_crash_after_retirement_intent_before_remove_retries_exact_stopped_source(self):
        self.enable_source_bootstrap()
        change = self.runtime.change
        def crash_before_remove(arguments):
            if arguments == ['rm', '1' * 64]: raise RuntimeError('process lost before removal')
            change(arguments)
        self.runtime.change = crash_before_remove
        with self.assertRaisesRegex(RuntimeError, 'before removal'): self.updater.stop_for_rollback()
        self.assertEqual(self.record['sourceRetirement']['phase'], 'retiring')
        self.assertIn('1' * 64, self.objects)
        self.assertNotIn('7' * 64, self.objects)
        self.runtime.change = change
        self.updater.stop_for_rollback()
        self.assertNotIn('1' * 64, self.objects)
        self.assertEqual(self.objects['7' * 64]['Config']['Env'][-1], 'ORBIS_CONTROLLER_PRESERVE_NETWORK_ACCESS=1')
        self.assertEqual(max(self.writer_counts), 1)

    def test_enablement_wrong_reconstructed_env_and_non_dedicated_source_fail_closed(self):
        self.enable_source_bootstrap()
        held = copy.deepcopy(self.record)
        self.record['controllerResetMount']['sourceMount'] = 'absent'
        with self.assertRaises(C.BOOTSTRAP.SourceBootstrapError): self.updater.validate_retirement(self.record)
        self.assertFalse(self.calls)
        self.record = held
        self.updater.stop_for_rollback()
        self.objects['7' * 64]['Config']['Env'][-1] = 'ORBIS_CONTROLLER_PRESERVE_NETWORK_ACCESS=0'
        self.record['sourceRetirement']['reconstructionDefinition'] = self.runtime.definition(self.objects['7' * 64])
        with self.assertRaises(ValueError): self.updater.start_original()
        self.assertFalse(any(call[0] == 'start' for call in self.calls))

    def test_enablement_lost_candidate_create_reply_retires_candidate_before_reconstruction(self):
        self.enable_source_bootstrap()
        engine = self.runtime.engine
        def lost_create(method, route, body=None, **kwargs):
            result = engine(method, route, body, **kwargs)
            if method == 'POST' and route.endswith('name=' + self.record['candidateName']):
                raise RuntimeError('candidate create reply lost')
            return result
        self.runtime.engine = lost_create
        with self.assertRaisesRegex(RuntimeError, 'candidate create reply lost'): self.updater.start_target()
        self.assertNotIn('candidateId', self.record)
        self.runtime.engine = engine
        self.updater.stop_for_rollback()
        self.assertNotIn('2' * 64, self.objects)
        self.assertLess(self.calls.index(['rm', '2' * 64]), next(index for index, call in enumerate(self.calls) if call[:2] == ['create', '7' * 64]))
        self.assertEqual(self.objects['7' * 64]['Config']['Env'][-1], 'ORBIS_CONTROLLER_PRESERVE_NETWORK_ACCESS=1')
        self.assertEqual(max(self.writer_counts), 1)

    def test_enabled_and_legacy_sources_keep_existing_review_paths(self):
        before = copy.deepcopy(self.record['sourceRetirement'])
        with mock.patch.object(C.BOOTSTRAP, 'probe', return_value={'profile': C.BOOTSTRAP.CAPABLE}) as probe:
            self.updater.review_source_bootstrap(self.record)
        self.assertNotIn('sourceBootstrapEnablement', self.record)
        self.assertEqual(self.record['sourceRetirement'], before)
        probe.assert_called_once_with(self.updater, self.record, 'review')
        self.record.pop('sourceBootstrapProfile')
        source = self.record['source']
        source['Config']['Env'] = []
        self.record['current'] = {'commit': 'c' * 40, 'digest': source['Image']}
        key = (self.record['current']['commit'], self.record['current']['digest'], source['Image'])
        with mock.patch.dict(C.BOOTSTRAP.LEGACY_SOURCES, {key: 'd' * 64}), \
                mock.patch.object(C.BOOTSTRAP, 'probe', return_value={'profile': C.BOOTSTRAP.LEGACY}):
            self.updater.review_source_bootstrap(self.record)
        self.assertNotIn('sourceBootstrapEnablement', self.record)
        self.assertFalse(self.calls)

    def test_dedicated_cutover_retires_source_after_checkpoint_before_creating_candidate(self):
        self.updater.start_target()
        self.assertNotIn('1' * 64, self.objects)
        self.assertEqual(self.objects['2' * 64]['Name'], '/runtipi')
        self.assertTrue(self.objects['2' * 64]['State']['Running'])
        retirement = self.record['sourceRetirement']
        self.assertEqual(retirement['phase'], 'retired')
        self.assertIn('checkpointManifestSha256', retirement)
        self.assertLess(self.calls.index(['rm', '1' * 64]), next(i for i, call in enumerate(self.calls) if call[:2] == ['create', '2' * 64]))
        self.assertTrue(self.writer_counts and max(self.writer_counts) == 1)
        self.assertFalse(self.objects['6' * 64]['State']['Running'])
        self.assertEqual(self.objects['6' * 64]['Mounts'], [])

    def test_dedicated_rollback_reconstructs_one_stopped_source_and_never_reuses_old_id(self):
        original = copy.deepcopy(self.record['source'])
        self.updater.start_target()
        self.updater.stop_for_rollback()
        self.assertNotIn('2' * 64, self.objects)
        restored = self.objects['7' * 64]
        self.assertEqual(restored['Name'], '/runtipi')
        self.assertFalse(restored['State']['Running'])
        self.assertEqual(restored['Image'], original['Image'])
        self.assertEqual(restored['Config']['Hostname'], restored['Id'][:12])
        self.assertEqual(restored['Config']['Env'], original['Config']['Env'])
        self.assertEqual(restored['Mounts'], original['Mounts'])
        self.assertEqual(self.record['source'], original)
        self.updater.start_original()
        self.assertTrue(self.objects['7' * 64]['State']['Running'])
        self.assertFalse(any(call == ['start', original['Id']] for call in self.calls))
        self.assertNotIn('6' * 64, self.objects)
        self.assertEqual(max(self.writer_counts), 1)

    def test_incomplete_checkpoint_prevents_source_retirement(self):
        with mock.patch.object(C.TOOLS, 'read_record', return_value={'stage': 'snapshotting'}):
            with self.assertRaisesRegex(ValueError, 'durable checkpoint'):
                self.updater.start_target()
        self.assertIn('1' * 64, self.objects)
        self.assertNotIn(['rm', '1' * 64], self.calls)
        self.assertNotIn('2' * 64, self.objects)

    def test_lost_source_retirement_reply_reconstructs_source_without_any_duplicate_writer(self):
        change = self.runtime.change
        def lost(arguments):
            change(arguments)
            if arguments == ['rm', '1' * 64]: raise RuntimeError('reply lost')
        self.runtime.change = lost
        with self.assertRaises(RuntimeError): self.updater.start_target()
        self.assertEqual(self.record['sourceRetirement']['phase'], 'retiring')
        self.runtime.change = change
        self.updater.stop_for_rollback()
        self.assertEqual(self.objects['7' * 64]['Name'], '/runtipi')
        self.assertEqual(max(self.writer_counts), 1)

    def test_lost_candidate_creation_reply_is_adopted_before_dedicated_rollback_isolation(self):
        engine = self.runtime.engine
        def lost(method, route, body=None, **kwargs):
            result = engine(method, route, body, **kwargs)
            if method == 'POST' and route.endswith('name=' + self.record['candidateName']):
                raise RuntimeError('candidate create reply lost')
            return result
        self.runtime.engine = lost
        with self.assertRaisesRegex(RuntimeError, 'create reply lost'):
            self.updater.start_target()
        self.assertNotIn('candidateId', self.record)
        self.assertNotIn('1' * 64, self.objects)
        self.runtime.engine = engine
        self.updater.require_reset_mount = C.ControllerUpdate.require_reset_mount.__get__(self.updater, C.ControllerUpdate)
        binding = self.record['controllerResetMount']['binding']
        def only_writer(root, reader, selected, controller_id=None):
            writers = [item['Id'] for item in self.objects.values()
                       if any(m.get('Destination') == C.RESET.TARGET and m.get('RW') for m in item['Mounts'])]
            self.assertEqual(writers, [controller_id] if controller_id else [])
        with mock.patch.object(self.updater, 'optional_reset_enrollment', return_value=binding), \
                mock.patch.object(self.updater, 'reset_journal', return_value={'state': 'empty'}), \
                mock.patch.object(C.RESET, 'require_runtime'), \
                mock.patch.object(C.RESET, 'require_docker_isolation', side_effect=only_writer):
            self.updater.stop_for_rollback()
        self.assertNotIn('2' * 64, self.objects)
        self.assertEqual(self.objects['7' * 64]['Name'], '/runtipi')
        self.assertFalse(self.objects['7' * 64]['State']['Running'])

    def test_successful_dedicated_commit_retires_image_anchor_without_deleting_reset_backing(self):
        self.updater.start_target()
        self.assertFalse(self.updater.commit())
        self.assertNotIn('6' * 64, self.objects)
        self.assertTrue(self.objects['2' * 64]['State']['Running'])
        self.assertEqual(self.record['controllerResetMount']['journal'], {'state': 'empty'})
        self.assertFalse(any(any(flag in call for flag in ['--force', '--volumes', '-v']) for call in self.calls))

    def test_reconstruction_restore_uses_actual_writer_review_and_keeps_source_stopped(self):
        self.updater.start_target()
        self.updater.stop_for_rollback()
        saved = {'bundle': str(self.updater.snapshot), 'reviewId': 'verified-writers'}
        with mock.patch.object(C.TOOLS.RESTORE, 'review', return_value=saved) as review, \
                mock.patch.object(C.TOOLS.RESTORE, 'restore') as restore:
            self.assertTrue(self.updater.restore_reconstructed_checkpoint())
        review.assert_called_once_with(self.root, self.runtime.reader, self.updater.snapshot)
        restore.assert_called_once_with(self.root, self.runtime.reader, saved,
            self.updater.path / 'reconstructed-source-restore.json', host_writers_stopped=True, recover=False)
        self.assertFalse(self.objects['7' * 64]['State']['Running'])
        self.assertEqual(self.record['sourceRetirement']['phase'], 'restored')
        self.assertEqual(max(self.writer_counts), 1)

    def test_recovery_after_source_restart_never_replays_completed_checkpoint(self):
        self.updater.start_target()
        self.updater.stop_for_rollback()
        review = {'bundle': str(self.updater.snapshot), 'reviewId': 'verified-writers'}
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory) / 'application-data'
            def copy_checkpoint(*args, **kwargs): data.write_text('checkpoint data')
            with mock.patch.object(C.TOOLS.RESTORE, 'review', return_value=review), \
                    mock.patch.object(C.TOOLS.RESTORE, 'restore', side_effect=copy_checkpoint), \
                    mock.patch.object(Path, 'exists', return_value=False), \
                    mock.patch.object(Path, 'is_symlink', return_value=False):
                self.updater.restore_reconstructed_checkpoint()
            save = self.updater.save
            def crash_after_healthy(record):
                if record.get('phase') == 'rolled-back':
                    raise RuntimeError('process lost before rollback decision save')
                save(record)
            with mock.patch.object(self.updater, 'save', side_effect=crash_after_healthy):
                with self.assertRaisesRegex(RuntimeError, 'decision save'):
                    self.updater.start_original()
            self.assertTrue(self.objects['7' * 64]['State']['Running'])
            data.write_text('work written after the original restarted')
            self.updater.stop_for_rollback()
            completed = {'schema': C.TOOLS.RESTORE.SCHEMA, 'stage': 'complete', 'review': review, 'completed': [], 'active': None}
            with mock.patch.object(C.TOOLS.RESTORE, 'private_json', return_value=completed), \
                    mock.patch.object(C.TOOLS.RESTORE, 'review') as recheck, \
                    mock.patch.object(C.TOOLS.RESTORE, 'restore', side_effect=copy_checkpoint) as replay, \
                    mock.patch.object(Path, 'exists', return_value=True):
                self.assertTrue(self.updater.restore_reconstructed_checkpoint())
            recheck.assert_not_called()
            replay.assert_not_called()
            self.assertEqual(data.read_text(), 'work written after the original restarted')

    def test_forged_checkpoint_digest_cannot_restore_reconstructed_source_data(self):
        self.updater.start_target()
        self.updater.stop_for_rollback()
        self.record['sourceRetirement']['checkpointManifestSha256'] = 'f' * 64
        with mock.patch.object(C.TOOLS.RESTORE, 'restore') as restore:
            with self.assertRaisesRegex(ValueError, 'checkpoint changed'):
                self.updater.restore_reconstructed_checkpoint()
            restore.assert_not_called()
        self.assertFalse(self.objects['7' * 64]['State']['Running'])

    def test_lost_reconstruction_create_reply_adopts_only_its_exact_nonce_intent(self):
        self.updater.start_target()
        engine = self.runtime.engine
        def lost(method, route, body=None, **kwargs):
            result = engine(method, route, body, **kwargs)
            if method == 'POST' and 'reconstructed' in route: raise RuntimeError('create reply lost')
            return result
        self.runtime.engine = lost
        with self.assertRaisesRegex(RuntimeError, 'reply lost'):
            self.updater.stop_for_rollback()
        self.assertEqual(self.record['sourceRetirement']['phase'], 'reconstructing')
        self.runtime.engine = engine
        self.updater.stop_for_rollback()
        self.assertEqual(self.objects['7' * 64]['Name'], '/runtipi')
        self.assertEqual(self.record['sourceRetirement']['reconstructionId'], '7' * 64)
        self.assertEqual(max(self.writer_counts), 1)

    def test_reconstructed_bootstrap_probe_keeps_original_authority_and_bound_lookup(self):
        self.updater.start_target()
        self.updater.stop_for_rollback()
        del self.updater.lookup
        original = copy.deepcopy(self.record['source'])
        def probe(updater, record, phase):
            self.assertEqual(phase, 'rollback')
            self.assertTrue(callable(updater.lookup))
            self.assertEqual(record['source']['Id'], '7' * 64)
            record['bootstrapProbeObservation'] = 'fresh'
            updater.save(record)
            return {'profile': C.BOOTSTRAP.CAPABLE}
        with mock.patch.object(C.BOOTSTRAP, 'probe', side_effect=probe):
            C.ControllerUpdate.verify_source_bootstrap(self.updater)
        self.assertEqual(self.record['source'], original)
        self.assertEqual(self.record['bootstrapProbeObservation'], 'fresh')


class RejectedProbeRetirementTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        base = Path(temporary.name).resolve()
        self.updater = C.ControllerUpdate.__new__(C.ControllerUpdate)
        host = C.D.load('orbis-host.py', 'probe_retirement_host')
        self.updater.host, self.updater.P = host, host.IDENTITY.PUBLICATION
        self.updater.root, self.updater.context = base / 'install', 'fixture'
        self.updater.path, self.updater.snapshot = base / 'authority', base / 'snapshot'
        self.updater.key = 'a' * 64
        self.updater.current = {'digest': 'sha256:' + 'b' * 64}
        self.updater.target = {'image': 'ghcr.io/twentylines/orbis', 'digest': 'sha256:' + 'c' * 64}
        identifier, nonce = 'd' * 64, 'e' * 64
        image = self.updater.target['image'] + '@' + self.updater.target['digest']
        self.record = {'phase': 'preparing', 'daemonId': 'fixture-daemon', 'nonce': nonce,
                       'probeId': identifier, 'targetImageId': 'sha256:' + 'f' * 64,
                       'probeBody': {'Image': image, 'Labels': {'io.orbis.controller-probe': nonce},
                                     'HostConfig': {'NetworkMode': 'none', 'RestartPolicy': {'Name': 'no', 'MaximumRetryCount': 0}}},
                       'checkpoint': {'journal': str(base / 'checkpoint.json')}}
        self.journal = {'schema': 'orbis.update.v1', 'stage': 'aborted', 'failureStage': 'pulled',
                        'failureCode': C.CapabilityError.code, 'root': str(self.updater.root), 'dockerContext': 'fixture',
                        'snapshot': str(self.updater.snapshot), 'previousDigest': self.updater.current['digest'],
                        'targetDigest': self.updater.target['digest']}
        self.files, self.events = {}, []
        self.runtime_path = self.updater.path / 'runtime.json'
        self.journal_path = self.updater.snapshot.with_name(self.updater.snapshot.name + '.orbis-update.json')
        self.receipt_path = self.updater.path / 'capability-probe-retirement.json'
        self.files[self.runtime_path] = self.updater.P.canonical(self.record)
        self.files[self.journal_path] = self.updater.P.canonical(self.journal)
        @contextmanager
        def directory(path): yield path
        @contextmanager
        def file(directory, name, *args, **kwargs):
            path = directory / name
            if path not in self.files: raise FileNotFoundError(path)
            yield self.files[path]
        def atomic(path, body):
            self.files[path] = body
            self.events.append(json.loads(body)['phase'])
        self.updater.a = SimpleNamespace(protected_directory=directory, protected_file=file, atomic=atomic)
        self.updater.read = lambda: copy.deepcopy(self.record)
        runtime = C.D.DockerRestoreRuntime(SimpleNamespace(host=host, authority=self.updater.a, root=self.updater.root, context='fixture'))
        runtime.reader = mock.Mock()
        runtime.reader._object.return_value = {'ID': 'fixture-daemon'}
        self.updater.runtime = runtime
        self.objects = {identifier: {'Id': identifier, 'Image': self.record['targetImageId'],
            'Name': '/orbis-controller-probe-' + self.updater.key,
            'Config': {'Image': image, 'Labels': {'io.orbis.controller-probe': nonce}, 'Env': []},
            'HostConfig': copy.deepcopy(self.record['probeBody']['HostConfig']), 'Mounts': [],
            'State': {'Status': 'created', 'Running': False, 'StartedAt': '0001-01-01T00:00:00Z'},
            'NetworkSettings': {'Networks': {'none': {}}}}}
        runtime.engine = lambda method, route, **kwargs: None if identifier not in self.objects else self.updater.P.canonical(self.objects[identifier])
        def change(arguments):
            self.assertEqual(arguments, ['rm', identifier])
            self.events.append('rm')
            del self.objects[identifier]
        runtime.change = change

    def test_durable_abort_retires_only_probe_and_preserves_original_records(self):
        before = {path: value for path, value in self.files.items()}
        self.assertTrue(self.updater.retire_rejected_probe())
        self.assertFalse(self.objects)
        self.assertEqual(self.events, ['approved', 'rm', 'complete'])
        self.assertEqual({path: self.files[path] for path in before}, before)
        receipt = json.loads(self.files[self.receipt_path])
        self.assertEqual(receipt['schema'], C.PROBE_RETIREMENT)
        self.assertEqual(receipt['phase'], 'complete')

    def test_nonterminal_abort_never_deletes_or_writes_receipt(self):
        self.journal['stage'] = 'pulled'
        self.files[self.journal_path] = self.updater.P.canonical(self.journal)
        with self.assertRaisesRegex(ValueError, 'durable abort'):
            self.updater.retire_rejected_probe()
        self.assertFalse(self.events)

    def test_running_or_foreign_probe_is_preserved(self):
        identifier = self.record['probeId']
        original = copy.deepcopy(self.objects[identifier])
        for mutate in (lambda probe: probe['State'].update(Status='running', Running=True),
                       lambda probe: probe.update(Name='/runtipi'),
                       lambda probe: probe['Config']['Labels'].update({'io.orbis.controller-probe': 'foreign'}),
                       lambda probe: probe['Mounts'].append({'Source': '/data', 'Destination': '/data'}),
                       lambda probe: probe['HostConfig'].update(Binds=['/data:/data']),
                       lambda probe: probe['HostConfig'].update(Mounts=[{'Type': 'bind', 'Source': '/data', 'Target': '/data'}]),
                       lambda probe: probe['HostConfig'].update(VolumesFrom=['runtipi']),
                       lambda probe: probe['Config'].update(Volumes={'/data': {}}),
                       lambda probe: probe['HostConfig']['RestartPolicy'].update(Name='always')):
            self.objects[identifier] = copy.deepcopy(original)
            mutate(self.objects[identifier])
            with self.assertRaises(ValueError): self.updater.retire_rejected_probe()
            self.assertFalse(self.events)
            self.assertIn(identifier, self.objects)

    def test_lost_remove_reply_is_reconciled(self):
        change = self.updater.runtime.change
        def lost(arguments):
            change(arguments)
            raise RuntimeError('reply lost')
        self.updater.runtime.change = lost
        self.assertTrue(self.updater.retire_rejected_probe())
        self.assertEqual(self.events, ['approved', 'rm', 'complete'])

    def test_process_crash_after_remove_reconciles_approved_receipt_without_second_remove(self):
        class Crash(BaseException): pass
        change = self.updater.runtime.change
        def crash(arguments):
            change(arguments)
            raise Crash()
        self.updater.runtime.change = crash
        with self.assertRaises(Crash): self.updater.retire_rejected_probe()
        self.assertEqual(json.loads(self.files[self.receipt_path])['phase'], 'approved')
        self.updater.runtime.change = mock.Mock()
        self.assertTrue(self.updater.retire_rejected_probe())
        self.updater.runtime.change.assert_not_called()
        self.assertEqual(json.loads(self.files[self.receipt_path])['phase'], 'complete')

    def test_foreign_definition_after_approval_is_preserved(self):
        class Crash(BaseException): pass
        self.updater.runtime.change = mock.Mock(side_effect=Crash)
        with self.assertRaises(Crash): self.updater.retire_rejected_probe()
        self.objects[self.record['probeId']]['Config']['Env'].append('OTHER=changed')
        self.updater.runtime.change = mock.Mock()
        with self.assertRaisesRegex(ValueError, 'changed after retirement approval'):
            self.updater.retire_rejected_probe()
        self.updater.runtime.change.assert_not_called()


if __name__ == '__main__':
    unittest.main()
