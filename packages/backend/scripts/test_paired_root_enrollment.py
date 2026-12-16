import hashlib
import fcntl
import importlib.util
import json
import os
from os import close as os_close
import stat
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch

spec = importlib.util.spec_from_file_location('paired_root', Path(__file__).with_name('orbis-official-paired-root-enrollment.py'))
root = importlib.util.module_from_spec(spec)
spec.loader.exec_module(root)


class Refused(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def digest(body):
    return hashlib.sha256(body).hexdigest()


publisher_spec = importlib.util.spec_from_file_location(
    'paired_publisher', Path(__file__).with_name('orbis-official-paired-publisher.py'))
publisher = importlib.util.module_from_spec(publisher_spec)
publisher_spec.loader.exec_module(publisher)


class PairedRootTests(unittest.TestCase):
    def setUp(self):
        self.release_run = '47369105432'
        self.sentinel = publisher.SENTINEL_PACKAGES[self.release_run]
        environment = patch.dict(os.environ, {'DRAFT_SENTINEL_PACKAGE_RUN': self.release_run})
        environment.start()
        self.addCleanup(environment.stop)
        self.runtime = SimpleNamespace(
            require=require, sha=digest, Refused=Refused, WORK=root.WORK, ROOT=root.WORK / 'server',
            REPO='twentylines/orbis', DOCKER=['docker', '--context', 'default'], run=Mock(),
            sentinel_pin=Mock(return_value=self.sentinel), load=Mock(return_value=publisher),
        )
        self.target = ('v0.9.14-beta.1', 'b' * 40, 'sha256:' + 'c' * 64, '4.12.0', 42)
        self.bundle = root.WORK / 'rehearsal-proofs' / 'attestations.jsonl'
        self.selection = root.WORK / 'verified-selection'
        self.assets = {name: 'sha256:' + 'd' * 64 for name in root.ASSETS.values()}
        self.result = {'draftRehearsal': root.CASE, 'draftStagedTarget': True, 'draftTargetDigest': self.target[2],
                       'draftPublisherRuns': [20, 42], 'draftAssetDigests': {self.target[0]: self.assets}}
        self.environment = {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted',
                            'GITHUB_REPOSITORY': self.runtime.REPO, 'DRAFT_UPGRADE_CASE': root.CASE,
                            'DRAFT_STAGED_TARGET': 'true', 'DRAFT_SENTINEL_PACKAGE_RUN': self.release_run}

    def test_only_retry_transient_recovery_unavailability_with_a_limit(self):
        expected = {'state': 'prepared', 'portalUrl': 'https://localhost:9443/sentinel/recovery/', 'unitState': None}
        unavailable = {'state': 'unavailable', 'portalUrl': None, 'unitState': None}
        with patch.object(root.time, 'sleep'):
            self.runtime.http = Mock(side_effect=[(unavailable, {}), (expected, {})])
            root._prepared_access(self.runtime, 'session', expected)
            for state, count in [('storage-review', 1), ('unavailable', 6)]:
                self.runtime.http = Mock(return_value=({**unavailable, 'state': state}, {}))
                with self.assertRaises(Refused):
                    root._prepared_access(self.runtime, 'session', expected)
                self.assertEqual(self.runtime.http.call_count, count)

    def test_scoped_preflight_requires_signed_candidate_to_pin_exact_sentinel(self):
        with patch.dict(os.environ, self.environment, clear=True), patch.object(root.os, 'geteuid', return_value=0):
            self.assertEqual(root._scope(self.runtime, self.target, '1', self.bundle, self.result), self.assets)
            self.runtime.sentinel_pin.return_value = {'sourceCommit': '51ee508aa913c48adeb7c8959e789fa8a3022726',
                                                      'sha256': 'a' * 64}
            with self.assertRaisesRegex(Refused, 'paired-root-core-sentinel-pin-refused'):
                root._scope(self.runtime, self.target, '1', self.bundle, self.result)
        self.runtime.run.assert_not_called()

    def test_prior_and_current_package_runs_cannot_verify_each_others_pins(self):
        newer = '47445835977'
        with patch.dict(os.environ, {**self.environment, 'DRAFT_SENTINEL_PACKAGE_RUN': newer}, clear=True), \
                patch.object(root.os, 'geteuid', return_value=0):
            with self.assertRaisesRegex(Refused, 'paired-root-core-sentinel-pin-refused'):
                root._scope(self.runtime, self.target, '1', self.bundle, self.result)
            self.runtime.sentinel_pin.return_value = publisher.SENTINEL_PACKAGES[newer]
            self.assertEqual(root._scope(self.runtime, self.target, '1', self.bundle, self.result), self.assets)

    def test_refuses_wrong_case_runner_proof_path_or_assets(self):
        for field, altered in (('RUNNER_ENVIRONMENT', 'self-hosted'), ('DRAFT_UPGRADE_CASE', 'local-recovery-install'),
                               ('DRAFT_SENTINEL_PACKAGE_RUN', '99')):
            with self.subTest(field=field), patch.dict(os.environ, {**self.environment, field: altered}, clear=True):
                with patch.object(root.os, 'geteuid', return_value=0), self.assertRaises(Refused):
                    root._scope(self.runtime, self.target, '1', self.bundle, self.result)
        with patch.dict(os.environ, self.environment, clear=True), patch.object(root.os, 'geteuid', return_value=0):
            with self.assertRaises(Refused):
                root._scope(self.runtime, self.target, '1', self.runtime.ROOT / self.bundle.name, self.result)
            self.result['draftAssetDigests'][self.target[0]] = {'bad': 'shape'}
            with self.assertRaises(Refused):
                root._scope(self.runtime, self.target, '1', self.bundle, self.result)
        self.runtime.run.assert_not_called()

    def test_fixed_verifier_cache_is_prepared_only_by_the_signed_installer(self):
        with TemporaryDirectory(dir=Path(__file__).resolve().parent) as scratch:
            self.runtime.WORK = Path(scratch)
            self.runtime.load = Mock()
            source = self.selection / 'scripts'
            installer = self.runtime.load.return_value
            def prepare(work, verified_cache):
                self.assertEqual(work.parent, self.runtime.WORK)
                self.assertEqual(verified_cache, root.VERIFIER_CACHE)
                self.assertEqual({item.name for item in work.iterdir()},
                                 {'toolkit', 'inputs', 'tmp', 'cache', 'config', 'state', 'data'})
                self.assertEqual(stat.S_IMODE(work.stat().st_mode), 0o700)
                return verified_cache / 'verified-gh', ['protected installer input']
            installer._prepare_verifier.side_effect = prepare
            with patch.object(root, '_directory', return_value=77) as directory, patch.object(root.os, 'close') as close:
                # Use a controlled descriptor close without replacing the tempfile runtime's closes.
                close.side_effect = lambda fd: os_close(fd) if fd != 77 else None
                root._prepare_verifier_cache(self.runtime, source)
            self.runtime.load.assert_called_once_with('orbis-sentinel-install', source)
            self.assertEqual([call.args[1] for call in directory.call_args_list],
                             [root.VERIFIER_CACHE.parent, root.VERIFIER_CACHE])
            installer._check_files.assert_called_once_with(['protected installer input'])
            self.assertEqual(list(self.runtime.WORK.iterdir()), [])

    def test_verifier_cache_failure_is_redacted_and_prevents_ready_result(self):
        with patch.object(root, '_directory', side_effect=OSError('private installer path')):
            with self.assertRaisesRegex(Refused, '^paired-root-verifier-cache-provision-refused$'):
                root._prepare_verifier_cache(self.runtime, self.selection / 'scripts')

    def test_post_failure_trust_footprint_distinguishes_lock_pending_and_cache(self):
        with TemporaryDirectory() as scratch:
            store = Path(scratch).resolve()
            lock = store / 'trust.lock'
            with (patch.object(root, 'TRUST', store), patch.object(root, '_directory', side_effect=lambda *_:
                    os.open(store, os.O_RDONLY | os.O_DIRECTORY)),
                  patch.object(root, '_installed_cache_readback', return_value='installed-cache-refused') as cache,
                  patch.object(root.os, 'fstatvfs', return_value=SimpleNamespace(f_flag=0))):
                self.assertEqual(root._trust_footprint(self.runtime), 'trust-lock-missing')
                lock.write_bytes(b'')
                lock.chmod(0o644)
                self.assertEqual(root._trust_footprint(self.runtime), 'trust-lock-refused')
                lock.chmod(0o600)
                with lock.open('rb') as busy:
                    fcntl.flock(busy, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self.assertEqual(root._trust_footprint(self.runtime), 'trust-lock-busy')
                pending = store / '.generation.pending'
                pending.write_bytes(b'private bytes never read by the diagnostic')
                self.assertEqual(root._trust_footprint(self.runtime), 'trust-publication-pending')
                pending.unlink()
                (store / 'tuf-private-test').mkdir()
                self.assertEqual(root._trust_footprint(self.runtime), 'trust-scratch-remains')
                (store / 'tuf-private-test').rmdir()
                with patch.object(root.os, 'ST_NOEXEC', 8, create=True), patch.object(
                        root.os, 'fstatvfs', return_value=SimpleNamespace(f_flag=8)):
                    self.assertEqual(root._trust_footprint(self.runtime), 'trust-scratch-noexec')
                cache.assert_not_called()
                self.assertEqual(root._trust_footprint(self.runtime), 'installed-cache-refused')
                self.assertEqual(list(store.iterdir()), [lock])

    def test_cache_diagnostic_checks_package_and_reader_bytes_before_running(self):
        with TemporaryDirectory() as scratch:
            install = Path(scratch).resolve()
            module = install / 'releases' / self.sentinel['version'] / 'src' / 'orbis_sentinel'
            module.mkdir(parents=True)
            path = module / 'core_trust_bootstrap.py'
            pinned = b'fixture exact source'
            path.write_bytes(pinned)
            path.chmod(0o644)
            initializer = module / '__init__.py'
            initializer.write_bytes(pinned)
            initializer.chmod(0o644)
            (install / 'current').symlink_to('releases/' + self.sentinel['version'])
            def directory(runtime, target, *, mode):
                self.assertEqual((target, mode), (module, 0o755))
                return os.open(target, os.O_RDONLY | os.O_DIRECTORY)
            with (patch.object(root, 'SENTINEL_ROOT', install), patch.object(root, '_directory', side_effect=directory),
                  patch.object(root, '_CACHE_READER_INITIALIZERS', {self.sentinel['version']: digest(pinned)}),
                  patch.object(root, '_CACHE_READER_MODULES', {path.name: digest(pinned)}),
                  patch.object(root, '_read', return_value=root._encode({'wrong': 'package'})) as read,
                  patch.object(root.subprocess, 'run') as invoke):
                self.assertEqual(root._installed_cache_readback(self.runtime), 'installed-package-pin-refused')
                invoke.assert_not_called()
                read.return_value = root._encode(self.sentinel)
                invoke.return_value = SimpleNamespace(returncode=11)
                self.assertEqual(root._installed_cache_readback(self.runtime), 'installed-cache-refused')
                proposed = invoke.call_args
                self.assertEqual(proposed.args[0][-1], str(module.parent))
                self.assertEqual(proposed.kwargs['stdout'], root.subprocess.DEVNULL)
                self.assertEqual(proposed.kwargs['stderr'], root.subprocess.DEVNULL)
                self.assertNotIn('GH_TOKEN', proposed.kwargs['env'])
                invoke.return_value = SimpleNamespace(returncode=21)
                self.assertEqual(root._installed_cache_readback(self.runtime, tuf_scratch=install), 'tuf-timed-out')
                proposed = invoke.call_args
                self.assertEqual(proposed.args[0][-2:], [str(module.parent), str(install)])
                self.assertEqual(proposed.kwargs['timeout'], 85)
                self.assertEqual(proposed.kwargs['env'], {'PATH': os.defpath, 'LC_ALL': 'C'})
                path.write_bytes(b'unmatched reader')
                self.assertEqual(root._installed_cache_readback(self.runtime), 'installed-cache-reader-unverified')
                self.assertEqual(invoke.call_count, 2)

    def test_tuf_readback_owns_and_removes_only_its_fixture_scratch(self):
        with TemporaryDirectory() as parent:
            self.runtime.WORK = Path(parent).resolve()
            trust = self.runtime.WORK / 'existing-trust'
            trust.mkdir()
            keep = trust / 'existing-record'
            keep.write_bytes(b'fixture retention')

            def inspect(runtime, *, tuf_scratch):
                self.assertIs(runtime, self.runtime)
                self.assertEqual(tuf_scratch.parent, runtime.WORK)
                self.assertEqual(stat.S_IMODE(tuf_scratch.stat().st_mode), 0o700)
                (tuf_scratch / 'temporary-root-output').write_bytes(b'synthetic vendor result')
                return 'tuf-roots-validated'

            with (patch.object(root, '_directory', side_effect=lambda runtime, path:
                    os.open(path, os.O_RDONLY | os.O_DIRECTORY)),
                  patch.object(root, '_installed_cache_readback', side_effect=inspect) as readback):
                self.assertEqual(root._installed_tuf_readback(self.runtime), 'tuf-roots-validated')
                readback.assert_called_once()
            self.assertEqual(list(self.runtime.WORK.iterdir()), [trust])
            self.assertEqual(keep.read_bytes(), b'fixture retention')

    def test_tuf_probe_maps_exact_vendor_and_root_validation_stages(self):
        tests = (
            (OSError('private path'), b'', None, 20),
            (subprocess.TimeoutExpired(['private argument'], 60), b'', None, 21),
            (subprocess.CalledProcessError(3, ['private argument'], stderr=b'private diagnostic'), b'', None, 22),
            (None, b'', None, 23),
            (None, b'x' * 129, None, 23),
            (None, b'{:malformed}', None, 23),
            (None, b'[]', None, 23),
            (None, b'{}\n' * 5, None, 23),
            (None, b'{}', ValueError('private vendor body'), 24),
            (None, b'{}', None, None),
        )
        for error, output, validation, code in tests:
            with self.subTest(code=code, size=len(output)):
                vendor = SimpleNamespace(run=Mock(side_effect=error), DEVNULL=subprocess.DEVNULL,
                                         TimeoutExpired=subprocess.TimeoutExpired, CalledProcessError=subprocess.CalledProcessError)
                trust = SimpleNamespace(subprocess=vendor, ROOT_LIMIT=128, _validate_roots=Mock(side_effect=validation))
                validate = trust._validate_roots
                def acquire(binary):
                    self.assertEqual(binary, b'fixture pinned binary')
                    trust.subprocess.run('fixture vendor command')
                    trust._validate_roots(output)
                trust._acquire_roots = Mock(side_effect=acquire)
                namespace = {'trust': trust, 'binary': b'fixture pinned binary',
                             'sys': SimpleNamespace(argv=['-', 'fixture source', 'fixture scratch'])}
                if code is None:
                    exec(root._TUF_ACQUISITION, namespace)
                else:
                    with self.assertRaises(SystemExit) as enclosed:
                        exec(root._TUF_ACQUISITION, namespace)
                    self.assertEqual(enclosed.exception.code, code)
                trust._acquire_roots.assert_called_once_with(b'fixture pinned binary')
                vendor.run.assert_called_once_with('fixture vendor command')
                if code in (None, 24):
                    validate.assert_called_once_with(output)
                else:
                    validate.assert_not_called()

    def test_review_remains_refused_after_recording_only_the_fixed_diagnostic(self):
        raw = b'fixture staged input'
        assets = {name: 'sha256:' + digest(raw) for name in root.ASSETS.values()}
        facts = {}
        with (patch.object(root, '_directory'), patch.object(root.os, 'close'),
              patch.object(root, '_read', return_value=raw),
              patch.object(root, '_review_process', return_value=(None, 'installed-review-refused')),
              patch.object(root, '_review_footprint', return_value='operation-created-without-trust'),
              patch.object(root, '_trust_footprint', return_value='cache-verified-trust-unretained') as trust,
              patch.object(root, '_installed_tuf_readback', return_value='tuf-roots-validated') as tuf,
              patch.object(root, '_approve') as approval):
            with self.assertRaisesRegex(Refused, '^paired-root-publisher-review-command-refused$'):
                root._source(self.runtime, self.target, '1', self.bundle, self.selection, 'a' * 64, assets, facts)
        self.assertEqual(facts, {'localRecoveryPublisherInputCheck': 'verified',
                                 'localRecoveryPublisherReviewCommand': 'installed-review-refused',
                                 'localRecoveryPublisherReviewFootprint': 'operation-created-without-trust',
                                 'localRecoveryPublisherTrustCheck': 'cache-verified-trust-unretained',
                                 'localRecoveryPublisherTufCheck': 'tuf-roots-validated'})
        trust.assert_called_once_with(self.runtime)
        tuf.assert_called_once_with(self.runtime)
        approval.assert_not_called()

    def test_staged_source_carries_exact_detached_publisher_and_distinct_approval(self):
        raw = b'synthetic staged bundle'
        copy_sha = 'f' * 64
        operation = digest(root._encode([root.CASE, *self.target[1:3], self.target[4], '1', copy_sha, digest(raw)]))
        core = dict(zip(('tag', 'commit', 'digest'), self.target[:3]))
        inputs = {filename: key.encode() for key, (filename, _) in root.SELECTION.items()}
        assets = {name: 'sha256:' + digest(inputs[root.SELECTION[key][0]]) for key, name in root.ASSETS.items()}
        stage = {'run': '42', 'attempt': '1', 'attestations': {'sha256': digest(raw)}, 'trustGeneration': '5' * 64,
                 'assets': {key: {'sha256': assets[value][7:]} for key, value in root.ASSETS.items()}}
        plan = {'schema': 'orbis.host-source-staged-plan.v1', 'operationId': operation, 'mode': 'release',
                'root': str(self.runtime.ROOT), 'context': 'default', 'copyCustodySha256': copy_sha,
                'staged': stage, 'core': core}
        plan_body = root._encode(plan)
        plan_sha = digest(plan_body)
        receipt = {'schema': 'orbis.host-source-staged-receipt.v1', 'policy': 'orbis.attested-staged-installer.v1',
                   'operationId': operation, 'planSha256': plan_sha, 'staged': stage, 'associatedCore': core,
                   'manifest': {'gitSourceProof': 'A' * 44000}, 'copy': {
                       'inventory': {f'orbis-host-fixture-{index}.py': 'a' * 64 for index in range(128)}},
                   'producer': {'installation': {'files': {
                       f'src/orbis_sentinel/fixture_{index}.py': {'bytes': 100, 'sha256': 'b' * 64}
                       for index in range(88)}}}}
        receipt_body = root._encode(receipt)
        receipt_sha = digest(receipt_body)
        self.assertGreater(len(receipt_body), 65536)
        canned = [
            {'phase': 'review-required', 'schema': plan['schema'], 'operationId': operation, 'planSha256': plan_sha},
            {'phase': 'publisher-evidence-complete', 'schema': receipt['schema'],
             'operationId': operation, 'receiptSha256': receipt_sha},
        ]
        facts = {}
        records = {**inputs, 'plan.json': plan_body, 'receipt.json': receipt_body}

        def read(runtime, path, limit):
            body = raw if path == self.bundle else records[path.name]
            runtime.require(len(body) <= limit, 'paired-root-record-refused')
            return body

        with (patch.object(root, '_directory'), patch.object(root.os, 'close'),
              patch.object(root, '_read', side_effect=read) as records_read,
              patch.object(root, '_review_process', return_value=(canned[0], 'accepted')) as review_command,
              patch.object(root, '_call', return_value=canned[1]) as verify_command, patch.object(root, '_approve') as approve):
            result = root._source(self.runtime, self.target, '1', self.bundle, self.selection, copy_sha, assets, facts)
            self.assertEqual([(call.args[1].name, call.args[2]) for call in records_read.call_args_list[-2:]],
                             [('plan.json', 65536), ('receipt.json', 1024 * 1024)])
            for changed_body, expected in ((receipt_body + b' ', 'paired-root-review-refused'),
                                           (receipt_body + b' ' * (1024 * 1024), 'paired-root-record-refused')):
                records['receipt.json'] = changed_body
                with self.subTest(expected=expected), self.assertRaisesRegex(Refused, expected):
                    root._source(self.runtime, self.target, '1', self.bundle, self.selection, copy_sha, assets, {})
        self.assertEqual(result, {'operationId': operation, 'receiptSha256': receipt_sha})
        self.assertEqual(facts, {'localRecoveryPublisherInputCheck': 'verified',
                                 'localRecoveryPublisherReviewCommand': 'accepted'})
        self.assertEqual(review_command.call_args_list[0].args[1], (
            *root.SENTINEL, '--review-staged-host-source', operation, '--installer-selection', str(self.selection),
            '--host-copy-sha256', copy_sha, '--staged-publisher-bundle', str(self.bundle),
            '--staged-publisher-run', '42', '--staged-publisher-attempt', '1'))
        self.assertEqual(verify_command.call_args_list[0].args[1], (*root.SENTINEL, '--verify-host-source', operation))
        self.assertEqual(approve.call_args_list[0].args[2], {'schema': 'orbis.host-source-staged-approval.v1',
                                                     'operationId': operation, 'planSha256': plan_sha})

    def test_modified_selected_asset_never_enters_installed_review_command(self):
        with (patch.object(root, '_directory'), patch.object(root.os, 'close'),
              patch.object(root, '_read', return_value=b'changed source'), patch.object(root, '_review_process') as process,
              self.assertRaisesRegex(Refused, '^paired-root-publisher-selected-input-refused$')):
            root._source(self.runtime, self.target, '1', self.bundle, self.selection, 'a' * 64, self.assets, {})
        process.assert_not_called()

    def test_cannot_stop_when_any_unexpected_docker_workload_is_active(self):
        ids = [str(value) * 64 for value in range(1, 6)]
        inventory = '\n'.join(f'{ident} true {self.runtime.ROOT}' for ident in ids[:4])
        self.runtime.run.side_effect = [inventory, '\n'.join(ids), 'sha256:' + 'b' * 64, self._console(ids[-1], name='/unrelated')]
        with self.assertRaises(Refused):
            root._quiesce(self.runtime, {'priorMain': {'id': ids[0]}})
        self.assertEqual(self.runtime.run.call_count, 4)
        self.assertTrue(all('stop' not in call.args[0] for call in self.runtime.run.call_args_list))

    @staticmethod
    def _console(identifier, name='/orbis-sentinel-console'):
        return json.dumps({
            'Id': identifier, 'Image': 'sha256:' + 'b' * 64, 'Name': name, 'State': {'Running': True},
            'Config': {'Entrypoint': ['/usr/local/bin/orbis-wake'], 'User': '65534:65534', 'Env': ['ORBIS_CONSOLE=1'],
                       'Labels': {'io.orbis.role': 'controller', 'io.orbis.sentinel.console': 'd' * 64}},
            'HostConfig': {'ReadonlyRootfs': True, 'Privileged': False, 'CapDrop': ['ALL'], 'CapAdd': None, 'PortBindings': {}},
            'Mounts': [{'Type': 'bind', 'Destination': '/sentinel.html', 'RW': False}],
        })

    def test_console_must_be_read_only_and_use_the_reviewed_image(self):
        identifier = '5' * 64
        for image, writable in (('c', False), ('b', True)):
            listener = json.loads(self._console(identifier))
            listener['Mounts'][0]['RW'] = writable
            self.runtime.run.side_effect = ['sha256:' + image * 64, json.dumps(listener)]
            with self.assertRaises(Refused):
                root._fixture_console(self.runtime, '1' * 64, {identifier})

    def test_stops_only_bound_main_and_reverse_proxy_after_inventory_check(self):
        self._stop_bound_services([])
        self._stop_bound_services(['5' * 64])

    def _stop_bound_services(self, console):
        ids = [str(value) * 64 for value in range(1, 5)]
        inventory = '\n'.join(f'{ident} true {self.runtime.ROOT}' for ident in ids)
        policy = {'Name': 'unless-stopped', 'MaximumRetryCount': 0}
        stopped = False
        operations = []

        def run(arguments, **_):
            nonlocal policy, stopped
            action = arguments[len(self.runtime.DOCKER):]
            if arguments[0] == '/usr/bin/systemctl':
                operations.append(arguments)
                return ''
            if action[0] == 'inspect':
                if action[2] == '{{.Image}}':
                    return 'sha256:' + 'b' * 64
                if action[-1] in console:
                    return self._console(action[-1])
                if action[1] != '--format' or action[-1] != ids[0]:
                    return inventory
                return f'{ids[0]} {"false" if stopped else "true"} {root._encode(policy).decode()}'
            if action[0] == 'ps':
                return '\n'.join((ids[1:3] if stopped else ids) + console)
            operations.append(arguments)
            if action[0] == 'update':
                self.assertEqual(action, ['update', '--restart', 'no', ids[0]])
                policy = {'Name': 'no', 'MaximumRetryCount': 0}
            elif action[0] == 'stop':
                self.assertEqual(action, ['stop', ids[0], ids[3]])
                # Docker stop changes the running state, not its configured restart policy.
                stopped = True
            else:
                self.fail('Unexpected fixture mutation')
            return ''

        self.runtime.run.side_effect = run
        root._quiesce(self.runtime, {'priorMain': {'id': ids[0], 'restartPolicy': policy}})
        self.assertTrue(stopped)
        self.assertEqual(policy, {'Name': 'no', 'MaximumRetryCount': 0})
        self.assertEqual(operations, [
            ['/usr/bin/systemctl', 'stop', 'orbis-host.service'],
            [*self.runtime.DOCKER, 'update', '--restart', 'no', ids[0]],
            [*self.runtime.DOCKER, 'stop', ids[0], ids[3]],
        ])

    def test_quiescence_refuses_main_policy_drift_before_any_mutation(self):
        ids = [str(value) * 64 for value in range(1, 5)]
        policy = {'Name': 'unless-stopped', 'MaximumRetryCount': 0}
        inventory = '\n'.join(f'{ident} true {self.runtime.ROOT}' for ident in ids)
        self.runtime.run.side_effect = [inventory, '\n'.join(ids), f'{ids[0]} true {{"Name":"always","MaximumRetryCount":0}}']
        with self.assertRaisesRegex(Refused, '^paired-root-main-restart-policy-refused$'):
            root._quiesce(self.runtime, {'priorMain': {'id': ids[0], 'restartPolicy': policy}})
        self.assertEqual(self.runtime.run.call_count, 3)
        self.assertTrue(all('stop' not in call.args[0] and 'update' not in call.args[0] for call in self.runtime.run.call_args_list))

    def test_quiescence_requires_observed_restart_disable_and_stopped_main(self):
        ids = [str(value) * 64 for value in range(1, 5)]
        policy = {'Name': 'unless-stopped', 'MaximumRetryCount': 0}
        inventory = '\n'.join(f'{ident} true {self.runtime.ROOT}' for ident in ids)
        initial = f'{ids[0]} true {root._encode(policy).decode()}'
        for final in (f'{ids[0]} false {root._encode(policy).decode()}', f'{ids[0]} true {{"Name":"no","MaximumRetryCount":0}}'):
            with self.subTest(final=final):
                self.runtime.run.side_effect = [inventory, '\n'.join(ids), initial, '', '', '', final]
                with self.assertRaisesRegex(Refused, '^paired-root-main-quiescence-refused$'):
                    root._quiesce(self.runtime, {'priorMain': {'id': ids[0], 'restartPolicy': policy}})

    def test_origin_commit_requires_new_exact_v1_review_and_approval(self):
        namespace = root.WORK / 'namespace'
        product = SimpleNamespace(ORIGIN_LOCAL_REVIEWS='local-recovery-reviews',
                                  ORIGIN_OPERATIONS='recovery-origin-operations', ORIGIN_COMPLETE='terminal schema fixture')
        operation, plan_sha, approval, receipt, installation = (str(value) * 64 for value in range(1, 6))
        reviewed = {'installationId': installation, 'priorMain': {'id': 'b' * 64}}
        plan = {'root': str(self.runtime.ROOT), 'context': 'default', 'dependencies': {
            'namespace': str(namespace), 'installationId': installation},
            'request': {'mode': 'unmanaged', 'origin': root.ORIGIN}}
        terminal = {'schema': product.ORIGIN_COMPLETE, 'origin': root.ORIGIN, 'operationId': operation,
                    'installationId': installation, 'planSha256': plan_sha, 'v1AuthorizationSha256': approval, 'main': {'id': 'a' * 64}}
        timeline = Mock()
        with (patch.object(root, '_stage_origin', return_value={'phase': 'awaits-v1-approval', 'planSha256': plan_sha}) as stage,
              patch.object(root, '_call', return_value={'phase': 'complete', 'receiptSha256': receipt}) as commit,
              patch.object(root, '_review', side_effect=[plan, terminal]), patch.object(root, '_approve', return_value=approval) as approve):
            self.assertEqual(root._origin(self.runtime, product, namespace, operation, '6' * 64, '7' * 64,
                                          reviewed, '8' * 64, '9' * 64, selection=self.selection,
                                          source_sha='a' * 64, result={}, timeline=timeline),
                             {'operationId': operation, 'receiptSha256': receipt, 'mainId': 'a' * 64, 'priorId': 'b' * 64})
        timeline.record.assert_called_once_with('afterCommit', terminal)
        self.assertEqual(stage.call_args.args[1][:7], (*root.HOST, 'origin', 'stage', operation))
        self.assertEqual(stage.call_args.args[2], 'a' * 64)
        for invocation in (stage.call_args.args[1], commit.call_args.args[1]):
            selection_option = invocation.index('--installer-selection')
            self.assertEqual(invocation[selection_option + 1:selection_option + 4],
                             (str(self.selection), '--selection-sha256', '6' * 64))
        self.assertEqual(commit.call_args.args[1][-2:], ('--phase-sha256', approval))
        self.assertEqual(approve.call_args.args[2]['schema'], 'orbis.recovery-admission-authorization.v1')
        self.assertEqual(approve.call_args.args[2]['planSha256'], plan_sha)

    def test_origin_stage_witness_reports_only_outer_kind_and_exact_signed_frame_sites(self):
        product = b"""import sys
def _host_stopped():
    raise PermissionError('private runtime path')
def _stage():
    _host_stopped()
def _origin_main(arguments):
    assert arguments == ['stage', 'fixture-operation']
    assert __file__ == sys.argv[0]
    try:
        _stage()
    except PermissionError as refused:
        print(refused, file=sys.stderr)
        return 1
raise SystemExit(_origin_main(sys.argv[2:]))
"""
        with TemporaryDirectory() as directory:
            script = Path(directory) / 'installed-host.py'
            script.write_bytes(product)
            script.chmod(0o600)
            launcher = (sys.executable, '-I', '-B', str(script))
            self.runtime.WORK = Path(directory)
            self.runtime.ENV = {}
            facts = {}
            with patch.object(root, 'HOST', launcher), self.assertRaisesRegex(Refused, '^paired-root-origin-stage-refused$'):
                root._stage_origin(self.runtime, (*launcher, 'origin', 'stage', 'fixture-operation'), digest(product), facts)
            self.assertEqual(facts, {'localRecoveryOriginStageWitness': {
                'outcome': 'unclassified-exit', 'kind': 'permission',
                'sites': ['_origin_main:10', '_stage:5', '_host_stopped:3'],
            }})
            self.assertNotIn('private runtime path', str(facts))
            self.assertEqual(script.read_bytes(), product)

    def test_origin_stage_witness_reaches_the_failure_inside_snapshot(self):
        product = b"""def _main():
    raise ValueError('private local recovery configuration')
def _snapshot():
    return _main()
def snapshot():
    return _snapshot()
def _stage():
    return snapshot()
def _origin_main():
    try:
        _stage()
    except ValueError:
        return 1
raise SystemExit(_origin_main())
"""
        with TemporaryDirectory() as directory:
            script = Path(directory) / 'installed-host.py'
            script.write_bytes(product)
            script.chmod(0o600)
            launcher = (sys.executable, '-I', '-B', str(script))
            self.runtime.WORK = Path(directory)
            self.runtime.ENV = {}
            facts = {}
            with patch.object(root, 'HOST', launcher), self.assertRaisesRegex(Refused, '^paired-root-origin-stage-refused$'):
                root._stage_origin(self.runtime, (*launcher, 'origin', 'stage', 'fixture-operation'), digest(product), facts)
            self.assertEqual(facts, {'localRecoveryOriginStageWitness': {
                'outcome': 'unclassified-exit', 'kind': 'value',
                'sites': ['snapshot:6', '_snapshot:4', '_main:2'],
            }})
            self.assertNotIn('private local recovery configuration', str(facts))

    def test_origin_stage_witness_refuses_substituted_product_before_running_it(self):
        product = b"print('unexpected would-be result')"
        with TemporaryDirectory() as directory:
            script = Path(directory) / 'installed-host.py'
            script.write_bytes(product)
            script.chmod(0o600)
            launcher = (sys.executable, '-I', '-B', str(script))
            self.runtime.WORK = Path(directory)
            self.runtime.ENV = {}
            facts = {}
            with patch.object(root, 'HOST', launcher), self.assertRaisesRegex(Refused, '^paired-root-origin-stage-refused$'):
                root._stage_origin(self.runtime, (*launcher, 'origin', 'stage', 'fixture-operation'), 'f' * 64, facts)
            self.assertEqual(facts, {'localRecoveryOriginStageWitness': {
                'outcome': 'unclassified-exit', 'kind': 'pin-refused', 'sites': [],
            }})

    def test_origin_stage_preserves_success_without_publishing_unneeded_diagnostic(self):
        product = b"""from pathlib import Path
import sys
assert sys.argv[1:] == ['origin', 'stage', 'fixture-operation']
assert Path(sys.argv[0]).read_bytes().startswith(b'from pathlib')
print('paired-origin-stage-site runtime _stage:123', file=sys.stderr)
print('{"phase":"awaits-v1-approval","planSha256":"fixture"}')
"""
        with TemporaryDirectory() as directory:
            script = Path(directory) / 'installed-host.py'
            script.write_bytes(product)
            script.chmod(0o600)
            launcher = (sys.executable, '-I', '-B', str(script))
            self.runtime.WORK = Path(directory)
            self.runtime.ENV = {}
            facts = {}
            with patch.object(root, 'HOST', launcher):
                self.assertEqual(
                    root._stage_origin(self.runtime, (*launcher, 'origin', 'stage', 'fixture-operation'), digest(product), facts),
                    {'phase': 'awaits-v1-approval', 'planSha256': 'fixture'})
            self.assertEqual(facts, {})

    def test_origin_stage_witness_refuses_unbounded_or_non_allowlisted_diagnostics(self):
        for line in (
            b'paired-origin-stage-site value _stage:123 path:/private',
            b'paired-origin-stage-site value _stage:123 _origin_main:50 _stopped:70 run:80',
            b'paired-origin-stage-site arbitrary _stage:123',
            b'paired-origin-stage-site value _stage:10000',
            b'paired-origin-stage-site pin-refused _stage:1',
            b'paired-origin-stage-site value _stage:100 \xff',
        ):
            with self.subTest(line=line):
                self.assertIsNone(root._origin_stage_site(line))
        self.assertEqual(root._origin_stage_site(b'paired-origin-stage-site value _stage:123'),
                         {'kind': 'value', 'sites': ['_stage:123']})

    def test_ambiguous_stage_witness_retains_the_refusal_without_untrusted_sites(self):
        result = {}

        def ambiguous(runtime, command, *, timeout, observe_stderr):
            self.assertEqual(timeout, 60)
            observe_stderr(b'paired-origin-stage-site value _stage:123')
            observe_stderr(b'paired-origin-stage-site type _stopped:456')
            return None, 'unclassified-exit'

        with (patch.object(root, '_review_process', side_effect=ambiguous) as process,
              self.assertRaisesRegex(Refused, '^paired-root-origin-stage-refused$')):
            root._stage_origin(self.runtime, (*root.HOST, 'origin', 'stage', 'fixture-operation'), 'a' * 64, result)
        process.assert_called_once()
        self.assertEqual(result, {'localRecoveryOriginStageWitness': {'outcome': 'unclassified-exit'}})


    def test_worker_then_builtin_listener_bind_real_product_review_contracts(self):
        namespace = root.WORK / 'namespace'
        installation = '1' * 64
        publisher = {'operationId': '2' * 64, 'receiptSha256': '3' * 64}
        origin = {'operationId': '4' * 64, 'receiptSha256': '5' * 64}
        worker_plan, worker_receipt, listener_plan, listener_receipt = (str(number) * 64 for number in range(6, 10))
        listener_operation = 'a' * 64
        image = 'sha256:' + 'b' * 64
        approve = 'c' * 64
        scope = {'installationId': installation, 'root': str(self.runtime.ROOT), 'context': 'default',
                 'origin': root.ORIGIN}
        reviewed_worker = {'schema': 'orbis.sentinel-retained-worker-review.v1', 'scope': scope,
                           'publication': publisher, 'imageId': image}
        verified_worker = {**reviewed_worker, 'schema': 'orbis.sentinel-retained-worker-receipt.v1'}
        reviewed_listener = {'schema': 'orbis.sentinel-recovery-listener-review.v2', 'operationId': listener_operation,
                             'scope': scope, 'listenPort': 9444, 'publication': publisher,
                             'workerReceiptSha256': worker_receipt, 'transport': {'origin': origin}, 'proxyContainerId': 'e' * 64}
        verified_listener = {**reviewed_listener, 'schema': 'orbis.sentinel-recovery-listener-receipt.v2',
                             'reviewSha256': listener_plan, 'approvalSha256': approve}
        replies = [
            {'phase': 'worker-awaits-approval', 'publisherOperationId': publisher['operationId'], 'reviewSha256': worker_plan},
            {'phase': 'retained-worker-verified', 'operationId': digest(root._encode(
                ['orbis.sentinel-retained-worker.v1', publisher['operationId'], worker_plan])),
             'receiptSha256': worker_receipt, 'imageId': image},
            {'phase': 'listener-awaits-approval', 'operationId': listener_operation, 'reviewSha256': listener_plan},
            {'phase': 'backend-prepared', 'operationId': listener_operation, 'pairSha256': 'd' * 64},
            {'phase': 'listener-verified', 'operationId': listener_operation, 'receiptSha256': listener_receipt},
        ]
        with (patch.object(root, '_call', side_effect=replies) as commands,
              patch.object(root, '_review', side_effect=[reviewed_worker, verified_worker, reviewed_listener, verified_listener]),
              patch.object(root, '_approve', return_value=approve) as approvals):
            self.assertEqual(root._worker_listener(self.runtime, namespace, installation, publisher, origin),
                             {'operationId': listener_operation, 'receiptSha256': listener_receipt, 'proxyId': 'e' * 64})
        self.assertEqual([call.args[1][4] for call in commands.call_args_list], [
            '--review-recovery-worker', '--apply-recovery-worker', '--review-recovery-listener',
            '--prepare-recovery-listener-backend', '--apply-builtin-recovery-listener'])
        for call in commands.call_args_list[2:]:
            self.assertIn(origin['operationId'], call.args[1])
            self.assertIn(origin['receiptSha256'], call.args[1])
            self.assertIn('9444', call.args[1])
        self.assertEqual([call.args[2]['schema'] for call in approvals.call_args_list],
                         ['orbis.sentinel-retained-worker-approval.v1', 'orbis.sentinel-recovery-listener-approval.v1'])
        reviewed_listener['transport'] = {'origin': {**origin, 'receiptSha256': '0' * 64}}
        with (patch.object(root, '_call', side_effect=replies) as commands,
              patch.object(root, '_review', side_effect=[reviewed_worker, verified_worker, reviewed_listener]),
              patch.object(root, '_approve', return_value=approve) as approvals, self.assertRaises(Refused)):
            root._worker_listener(self.runtime, namespace, installation, publisher, origin)
        self.assertEqual(commands.call_count, 3)
        self.assertEqual(approvals.call_count, 1)


class ReviewDiagnosticTests(unittest.TestCase):
    def test_listener_trace_records_only_the_allowed_resource_error_and_source_sites(self):
        result = {}

        def refused(runtime, command, *, timeout, observe_stderr):
            self.assertEqual(timeout, 120)
            observe_stderr(b'paired-worker-review-site os EMFILE:1024 recovery_listener_install:631 writer_journal:66')
            return None, 'unclassified-exit'

        with (patch.object(root, '_review_process', side_effect=refused),
              self.assertRaisesRegex(Refused, '^listener-refused$')):
            root._component_review(SimpleNamespace(require=require), root.SENTINEL, result,
                                   handler='_run_listener_install', modules={'recovery_listener_install', 'writer_journal'},
                                   state_key='listener', failure='listener-refused')
        self.assertEqual(result, {'listener': {'outcome': 'unclassified-exit', 'kind': 'os',
                         'resourceError': 'EMFILE', 'descriptorSoftLimit': 1024,
                         'sites': ['recovery_listener_install:631', 'writer_journal:66']}})

    def test_bootstrap_trace_selects_only_the_signed_entry_and_allowed_module_sites(self):
        result = {}
        command = (*root.SENTINEL, '--bootstrap', 'prepare-plan', '--bootstrap-operation', 'a' * 64)

        def refused(runtime, traced, *, timeout, observe_stderr):
            self.assertEqual(timeout, 180)
            self.assertEqual(traced[5:9], (command[3], root._WORKER_ENTRY_SHA,
                                           'orbis_sentinel.bootstrap_supervisor', 'run_published_bootstrap'))
            self.assertEqual(traced[10:], command[4:])
            observe_stderr(b'paired-worker-review-site value private_content:123')
            observe_stderr(b'paired-worker-review-site value bootstrap_supervisor:542 collector_execution:221')
            return None, 'unclassified-exit'

        with (patch.object(root, '_review_process', side_effect=refused),
              self.assertRaisesRegex(Refused, '^bootstrap-refused$')):
            root._component_review(SimpleNamespace(require=require), command, result,
                                   handler_module='orbis_sentinel.bootstrap_supervisor', handler='run_published_bootstrap',
                                   modules={'bootstrap_supervisor', 'collector_execution'}, state_key='bootstrap',
                                   failure='bootstrap-refused', timeout=180)
        self.assertEqual(result, {'bootstrap': {'outcome': 'unclassified-exit', 'kind': 'value',
                                                'sites': ['bootstrap_supervisor:542', 'collector_execution:221']}})

    def test_allowlisted_diagnostics_recognize_fixed_messages_only(self):
        output = root._ReviewOutput()
        output.stderr(b'orbis-sentinel: error: Invalid staged Host source')
        output.stderr(b' review arguments.\n')
        self.assertEqual(output.reason, 'arguments-refused')
        output.stderr(b'out-of-scope \x7f fake ' + b'x' * 1024 + b'Host source review plan did not complete; retain its private operation.\n')
        self.assertEqual(output.reason, 'arguments-refused')
        output.stderr(b'Host source review plan did not complete; retain its private operation.\n')
        self.assertEqual(output.reason, 'installed-review-refused')
        self.assertEqual(output.prefix, b'')

    def test_process_keeps_unknown_output_private_and_preserves_fixed_result(self):
        runtime = SimpleNamespace(ENV={'PATH': os.defpath}, WORK=Path(__file__).resolve().parent)
        output = "import sys;print('fake opaque output');print('fake private diagnostics',file=sys.stderr);sys.exit(1)"
        self.assertEqual(root._review_process(runtime, (sys.executable, '-I', '-B', '-c', output)),
                         (None, 'unclassified-exit'))
        fixed = ("import sys;print('Host source review plan did not complete; retain its private operation.',"
                 "file=sys.stderr);sys.exit(1)")
        self.assertEqual(root._review_process(runtime, (sys.executable, '-I', '-B', '-c', fixed)),
                         (None, 'installed-review-refused'))
        oversized = "import sys;sys.stdout.write('x'*10000)"
        self.assertEqual(root._review_process(runtime, (sys.executable, '-I', '-B', '-c', oversized)),
                         (None, 'output-bounds-refused'))


class BootstrapSourceReadbackTests(unittest.TestCase):
    def test_network_observation_reports_only_the_closed_boolean_schema(self):
        runtime = SimpleNamespace(ROOT=root.WORK / 'server')
        definition = {'collector': {'programSha256': 'a' * 64}}
        safe = {'stage': 'source-observation', 'sites': ['orbis-host-recovery-source:357']}
        fields = dict.fromkeys(root._BOOTSTRAP_NETWORK_FIELDS, True)
        fields['controllerNetworkIdMatches'] = False
        for network, expected in ((fields, dict(safe, network=fields)),
                                  ({**fields, 'private': 'discard'}, safe),
                                  ({**fields, 'localScope': 'discard'}, safe)):
            with self.subTest(network=network):
                with patch.object(root, '_review_process', return_value=(dict(safe, network=network), 'accepted')):
                    self.assertEqual(root._bootstrap_observe_readback(runtime, 'a' * 64, 'b' * 64, definition), expected)

    def test_read_only_observer_uses_exact_signed_hashes_and_safe_result_fields(self):
        runtime = SimpleNamespace(ROOT=root.WORK / 'server')
        definition = {'collector': {'programSha256': 'a' * 64}}
        output = {'stage': 'source-observation', 'sites': ['orbis-host-recovery-source:328'], 'private': 'discard'}
        with patch.object(root, '_review_process', return_value=(output, 'accepted')) as read:
            self.assertEqual(root._bootstrap_observe_readback(runtime, 'c' * 64, 'b' * 64, definition),
                             {'stage': 'unavailable'})
            read.assert_not_called()
            self.assertEqual(root._bootstrap_observe_readback(runtime, 'a' * 64, 'b' * 64, definition),
                             {'stage': 'source-observation', 'sites': ['orbis-host-recovery-source:328']})
            command = read.call_args.args[1]
            self.assertEqual(command[-2:], ('a' * 64, 'b' * 64))
            output['sites'].append('invalid protected content')
            self.assertEqual(root._bootstrap_observe_readback(runtime, 'a' * 64, 'b' * 64, definition),
                             {'stage': 'unavailable'})

    def test_readback_emits_only_fixed_phases_and_record_presence(self):
        runtime = SimpleNamespace(Refused=Refused, sha=digest)
        directory = root.STATE / 'recovery' / 'bootstrap' / ('a' * 64)
        capture_root = Path('/var/lib/orbis/state/fixture/bootstrap-sources')
        plan = {'captureRoot': str(capture_root), 'operationId': 'a' * 64}
        protected = {'held-review-intent.json': {'collectionNonce': 'b' * 43},
                     'worker.json': {'phase': 'awaiting-root-ack', 'protected': 'do not retain'},
                     'worker-capability.json': {'phase': 'invalid value do not retain'},
                     'source.json': {'protected': 'do not retain'}}

        def read(_runtime, path, _limit):
            if path.name not in protected:
                raise FileNotFoundError()
            return json.dumps(protected[path.name]).encode()

        with (patch.object(root, '_read', side_effect=read) as reads,
              patch.object(root, '_directory', return_value=12), patch.object(root.os, 'close')):
            evidence = root._bootstrap_source_readback(runtime, directory, plan)
            self.assertEqual(evidence, {'reviewIntent': True, 'captureDirectory': True,
                                        'worker': 'awaiting-root-ack', 'capability': 'unverified',
                                        'sourceRecord': True, 'witnessRecord': False})
            reads.reset_mock()
            self.assertEqual(root._bootstrap_source_readback(runtime, directory, {**plan, 'captureRoot': '/other/bootstrap-sources'}),
                             {'reviewIntent': False, 'captureDirectory': False})
            reads.assert_not_called()


class BootstrapSequenceTests(unittest.TestCase):
    def test_published_bootstrap_uses_separate_product_review_plan_and_activation_approvals(self):
        runtime = SimpleNamespace(require=require, Refused=Refused, sha=digest, ROOT=root.WORK / 'server')
        installation, main, review_sha, plan_sha, revision, ack, terminal, packet_sha = (
            str(number) * 64 for number in range(1, 9))
        publisher = {'operationId': 'a' * 64, 'receiptSha256': 'b' * 64}
        listener = {'operationId': 'c' * 64, 'receiptSha256': 'd' * 64, 'proxyId': 'e' * 64}
        prepared = {'publisher': publisher, 'listener': listener, 'origin': {'mainId': main},
                    'installationId': installation}
        operation = digest(root._encode([root.CASE, 'bootstrap', installation, publisher, listener]))
        stage_request = digest(root._encode([root.CASE, operation, plan_sha, 'stage']))
        activation_request = digest(root._encode([root.CASE, operation, plan_sha, 'activate']))
        review = {'schema': 'orbis.sentinel-bootstrap-review.v2', 'operationId': operation,
                  'installationId': installation, 'root': str(runtime.ROOT), 'context': 'default',
                  'origin': root.ORIGIN, 'publisher': publisher, 'main': {'id': main}}
        plan = {'schema': 'orbis.sentinel-bootstrap-plan.v2', 'operationId': operation, 'installationId': installation,
                'origin': root.ORIGIN, 'reviewSha256': review_sha, 'sourceSha256': 'f' * 64}
        packet = {'schema': 'orbis.sentinel-bootstrap-activation-packet.v1', 'operationId': operation,
                  'activationRequestId': activation_request, 'installationId': installation, 'publisher': publisher,
                  'publication': publisher, 'origin': root.ORIGIN, 'planSha256': plan_sha, 'reviewSha256': review_sha,
                  'key': {'revision': revision, 'ackReceiptId': ack}, 'stage': {'terminalReceiptSha256': terminal},
                  'candidate': {'projectedCommitSha256': '0' * 64}}
        release = {'phase': 'paired-published', 'operationId': operation, 'publicationSha256': 'e' * 64}
        replies = [
            {'phase': 'v1-bootstrap-review', 'plan': review, 'planSha256': review_sha},
            {'phase': 'plan-awaits-approval', 'operationId': operation, 'planSha256': plan_sha},
            {'phase': 'held-stage-complete', 'operationId': operation, 'planSha256': plan_sha,
             'requestId': stage_request, 'terminalReceiptSha256': terminal},
            {'phase': 'key-prepared', 'operationId': operation, 'planSha256': plan_sha, 'keyRevision': revision,
             'terminalReceiptSha256': terminal},
            {'phase': 'key-saved', 'operationId': operation, 'keyRevision': revision},
            {'phase': 'activation-awaits-approval', 'operationId': operation, 'packetSha256': packet_sha,
             'requestId': activation_request},
            {'phase': 'activation-armed', 'operationId': operation, 'packetSha256': packet_sha, 'intentSha256': 'f' * 64},
            {'phase': 'activation-committed', 'operationId': operation, 'planSha256': plan_sha, 'packetSha256': packet_sha,
             'commitSha256': '0' * 64, 'terminalReceiptSha256': terminal},
            {'phase': 'host-config-committed-held', 'operationId': operation, 'packetSha256': packet_sha,
             'completionSha256': '0' * 64},
            release,
        ]
        with (patch.object(root, '_call', side_effect=replies) as commands, patch.object(root, '_review',
              side_effect=[review, plan, {}, packet, {}]), patch.object(root, '_approve', return_value='1' * 64) as approval,
              patch.object(root, '_directory'), patch.object(root.os, 'close'), patch.object(root.os.path, 'lexists', return_value=False),
              patch.object(root, '_key_identity', return_value=('saved identity',)),
              patch.object(root, '_acknowledge', return_value={'ackReceiptId': ack, 'keyRevision': revision}) as hidden):
            saved, identity, accepted = root._bootstrap(runtime, prepared, Mock())
        self.assertEqual(accepted, release)
        self.assertEqual(identity, ('saved identity',))
        self.assertEqual(saved.name, 'emergency-key.txt')
        self.assertEqual(commands.call_args_list[0].args[1][4], 'review-bootstrap')
        self.assertEqual([command.args[1][5] for command in commands.call_args_list[1:]], [
            'prepare-plan', 'stage', 'prepare-key', 'save-key', 'prepare-activation', 'arm-activation',
            'collect-activation', 'commit-activation', 'release-activation'])
        self.assertEqual(hidden.call_args.args[1][5], 'acknowledge-key')
        self.assertEqual(hidden.call_args.args[2], saved)
        self.assertEqual([item.args[2]['schema'] for item in approval.call_args_list], [
            'orbis.sentinel-bootstrap-review-approval.v2', 'orbis.sentinel-bootstrap-approval.v2',
            'orbis.sentinel-bootstrap-activation-approval.v1'])


class HiddenKeyTests(unittest.TestCase):
    def setUp(self):
        self.runtime = SimpleNamespace(require=require, Refused=Refused, WORK=root.WORK)
        self.command = (*root.SENTINEL, '--bootstrap', 'acknowledge-key')
        self.key_file = root.WORK / 'paired-saved-key' / 'emergency-key.txt'
        self.key = b'fixture synthetic key\n'
        self.child = MagicMock()
        self.child.__enter__.return_value = self.child
        self.child.poll.side_effect = [None, 0]
        self.child.communicate.return_value = (b'{"ackReceiptId":"fixture"}', None)
        self.child.returncode = 0

    def exercise(self, after_prompt_flags=0):
        with (patch.object(root, '_read', return_value=self.key),
              patch.object(root.pty, 'openpty', return_value=(101, 102)),
              patch.object(root.termios, 'tcgetattr', side_effect=[
                  [0, 0, 0, root.termios.ECHO | root.termios.ECHONL], [0, 0, 0, after_prompt_flags]]),
              patch.object(root.termios, 'tcsetattr') as settings,
              patch.object(root.subprocess, 'Popen', return_value=self.child) as process,
              patch.object(root.select, 'select', return_value=([101], [], [])),
              patch.object(root.os, 'read', return_value=root._PROMPT),
              patch.object(root.os, 'write', return_value=len(self.key)) as write,
              patch.object(root.os, 'close') as close):
            try:
                result = root._acknowledge(self.runtime, self.command, self.key_file, key_is_valid=lambda key: True)
            except Refused as error:
                result = error
        return result, settings, process, write, close

    def test_saved_copy_is_only_written_to_hidden_controlling_tty(self):
        result, settings, process, write, close = self.exercise()
        self.assertEqual(result, {'ackReceiptId': 'fixture'})
        self.assertFalse(settings.call_args.args[2][3] & (root.termios.ECHO | root.termios.ECHONL))
        args, kwargs = process.call_args
        self.assertTrue(kwargs['start_new_session'])
        self.assertEqual(kwargs['stdin'], 102)
        self.assertEqual(kwargs['stderr'], root.subprocess.DEVNULL)
        self.assertNotIn('fixture synthetic key', repr(args))
        self.assertNotIn('fixture synthetic key', repr(kwargs['env']))
        write.assert_called_once_with(101, self.key)
        self.assertEqual([call.args[0] for call in close.call_args_list], [102, 101])

    def test_echo_regression_refuses_before_writing_key(self):
        result, _, _, write, _ = self.exercise(after_prompt_flags=root.termios.ECHO)
        self.assertIsInstance(result, Refused)
        write.assert_not_called()

    def test_native_output_containing_key_is_refused_without_a_raw_error(self):
        self.child.communicate.return_value = (self.key, None)
        result, _, _, _, _ = self.exercise()
        self.assertIsInstance(result, Refused)
        self.assertEqual(str(result), 'paired-root-key-ack-refused')


class OwnedKeyCleanupTests(unittest.TestCase):
    def test_only_original_root_owned_key_identity_can_be_unlinked(self):
        runtime = SimpleNamespace(require=require, Refused=Refused)
        directory = SimpleNamespace(st_dev=1, st_ino=2, st_mode=stat.S_IFDIR | 0o700, st_uid=0, st_nlink=1,
                                    st_size=128, st_mtime_ns=3, st_ctime_ns=4)
        key = SimpleNamespace(st_dev=1, st_ino=3, st_mode=stat.S_IFREG | 0o600, st_uid=0, st_nlink=1,
                              st_size=59, st_mtime_ns=3, st_ctime_ns=4)
        expected = (root._seal(directory), root._seal(key))
        path = root.WORK / 'paired-saved-key' / 'emergency-key.txt'
        for replacement in (False, True):
            seen = SimpleNamespace(**vars(key))
            seen.st_ino += int(replacement)
            with (patch.object(root, '_directory', return_value=55), patch.object(root.os, 'open', return_value=56),
                  patch.object(root.os, 'fstat', side_effect=[seen, directory]),
                  patch.object(root.os, 'stat', return_value=seen), patch.object(root.os, 'close'),
                  patch.object(root.os, 'fsync') as sync, patch.object(root.os, 'unlink') as unlink):
                self.assertEqual(root._remove_key(runtime, path, expected), not replacement)
            if replacement:
                unlink.assert_not_called()
                sync.assert_not_called()
            else:
                unlink.assert_called_once_with(path.name, dir_fd=55)
                sync.assert_called_once_with(55)


class OriginTimelineTests(unittest.TestCase):
    def test_exact_four_point_custody_and_redaction(self):
        prior, active, operation = ('1' * 64, '2' * 64, '3' * 64)
        image, withheld = 'sha256:' + '4' * 64, 'private-config-value'
        holder = '/runtipi-origin-prior-' + operation[:32]
        automatic, stopped = {'Name': 'unless-stopped'}, {'Name': 'no'}
        runtime = SimpleNamespace(ROOT=root.WORK / 'server')

        def container(identifier, name, policy, status, **host):
            running = status == 'running'
            return {'Id': identifier, 'Name': name, 'Image': image, 'Config': {
                'Env': ['NOT_FOR_LOG=' + withheld], 'Labels': {'com.docker.compose.project': 'runtipi',
                    'com.docker.compose.service': 'runtipi', 'com.docker.compose.project.working_dir': str(runtime.ROOT)}},
                'HostConfig': {'RestartPolicy': policy, 'Dns': None, 'OomKillDisable': None, **host},
                'Mounts': [{'Source': withheld}], 'Path': withheld, 'Args': [],
                'State': {'Status': status, 'Running': running, 'Pid': 20 if running else 0}}

        def stamp(value):
            return digest(root._encode(value))

        def definition(raw):
            return stamp({key: raw[key] for key in ('Config', 'HostConfig', 'Mounts', 'Path', 'Args')})

        networks = {'network': withheld}
        before = container(prior, '/runtipi', automatic, 'running')
        parked = container(prior, holder, stopped, 'exited')
        created = container(active, '/runtipi', stopped, 'created')
        started = container(active, '/runtipi', stopped, 'running', Dns=[])
        restored = container(active, '/runtipi', stopped, 'running', Dns=[], OomKillDisable=False, OtherPrivate=withheld)
        old_scalar, new_scalar = 'private-scalar-before', 'private-scalar-after'
        created['Config']['User'] = started['Config']['User'] = old_scalar
        restored['Config'].update(User=new_scalar, Healthcheck={}, StopTimeout=None, WorkingDir='', UnknownConfig=withheld)
        review = {'id': prior, 'definitionSha256': definition(before), 'networksSha256': stamp(networks),
                  'restartPolicy': automatic}
        terminal = {'operationId': operation, 'main': {'id': active, 'definitionSha256': definition(created)}}
        product = SimpleNamespace(digest=stamp, _origin_definition=definition, _origin_networks=lambda *_: networks,
            _origin_prior_runtime=Mock(return_value=review), CONTAINER_DEFINITION=SimpleNamespace(mounts=lambda rows: rows),
            _origin_creation=lambda raw, *_: {**raw['HostConfig'], 'RestartPolicy': stopped},
            _origin_stopped=lambda raw: require(raw['State']['Running'] is False, 'fixture-stopped'),
            _origin_never_started=lambda raw: require(raw['State']['Status'] == 'created', 'fixture-never-started'))
        observed = Mock(inspect=Mock(side_effect=[before, parked, created, parked, started, parked, restored]),
                        local_daemon=Mock(return_value=withheld))
        evidence = {}
        trace = root._OriginTimeline(runtime, product, observed, withheld, {'priorMain': review}, operation, evidence)
        trace.record('afterCommit', {**terminal, 'operationId': '8' * 64})
        self.assertEqual(evidence['afterCommit'], 'unavailable')
        observed.inspect.assert_called_once_with(prior)
        observed.local_daemon.return_value = 'other-daemon'
        trace.record('afterCommit', terminal)
        self.assertEqual(evidence['afterCommit'], 'unavailable')
        observed.inspect.assert_called_once_with(prior)
        observed.local_daemon.return_value = withheld
        trace.record('afterCommit', terminal)
        trace.record('beforeOutage')
        trace.record('afterOutage')
        self.assertEqual([call.args[0] for call in observed.inspect.call_args_list], [prior] + [prior, active] * 3)
        self.assertEqual(evidence['afterCommit']['priorChangedFields'], ['restartPolicy'])
        self.assertTrue(evidence['afterCommit']['activeDefinitionMatchesCommit'])
        self.assertTrue(evidence['afterCommit']['priorDefinitionMatchesReview'])
        self.assertEqual(evidence['beforeOutage']['activeChangedFields'], ['dns'])
        self.assertEqual(evidence['beforeOutage']['activeChangedFieldBuckets'], {
            'dns': {'before': 'null', 'after': 'empty-array'}})
        self.assertEqual(evidence['afterOutage']['activeChangedFields'],
            ['oomKillDisable', 'healthcheck', 'stopTimeout', 'user', 'workingDirectory', 'otherHostConfig', 'otherConfig'])
        self.assertEqual(evidence['afterOutage']['activeChangedFieldBuckets'], {
            'oomKillDisable': {'before': 'null', 'after': 'boolean'},
            'healthcheck': {'before': 'absent', 'after': 'empty-object'},
            'stopTimeout': {'before': 'absent', 'after': 'null'},
            'workingDirectory': {'before': 'absent', 'after': 'empty-string'},
            'otherHostConfig': {'before': 'empty-object', 'after': 'other'},
            'otherConfig': {'before': 'empty-object', 'after': 'other'},
        })
        self.assertTrue(evidence['afterOutage']['priorCreationMatchesBeforeReview'])
        self.assertTrue(evidence['afterOutage']['priorMatchesPrevious'])
        self.assertFalse(evidence['afterOutage']['activeMatchesPrevious'])
        exported = json.dumps(evidence)
        for private in (withheld, image, prior, active, operation, terminal['main']['definitionSha256'], old_scalar, new_scalar,
                        'OtherPrivate', 'UnknownConfig', 'NOT_FOR_LOG'):
            self.assertNotIn(private, exported)


class CaseEntryTests(unittest.TestCase):
    def test_case_starts_exact_released_workloads_and_only_calls_existing_outage_adapter(self):
        main, proxy, generation = 'a' * 64, 'b' * 64, 'c' * 64
        pair = Mock()
        recovery = Mock()
        runtime = SimpleNamespace(require=require, Refused=Refused, DOCKER=['docker'],
                                  load=Mock(return_value=pair), run=Mock(side_effect=[
                                      main + ' false', proxy + ' false', '', '']))
        events = Mock()
        prepared = {'origin': {'mainId': main}, 'listener': {'proxyId': proxy}, 'edgeGeneration': generation,
                    'originTimeline': events.timeline}
        key_file = root.WORK / 'paired-saved-key' / 'emergency-key.txt'
        release = {'phase': 'paired-published', 'operationId': 'f' * 64, 'publicationSha256': 'e' * 64}
        result = {}
        pair.verify_outage.side_effect = lambda *args, **kwargs: (events.outage(),
            kwargs['result'].update(localRecoveryIndependentTransportVerified=True))
        with (patch.object(root, 'prepare', return_value=prepared),
              patch.object(root, '_bootstrap', return_value=(key_file, ('fixture custody',), release)),
              patch.object(root, '_remove_key', return_value=True)):
            root.run(runtime, recovery, 'asset fixture', ('target fixture',), attempt='1',
                     bundle=root.WORK / 'proof' / 'attestations.jsonl', operator_session='session fixture', result=result)
        self.assertEqual(runtime.run.call_args_list[2].args[0], ['/usr/bin/systemctl', 'start', 'orbis-host.service'])
        self.assertEqual(runtime.run.call_args_list[3].args[0], ['docker', 'start', main, proxy])
        recovery.wait_for_restored_controller.assert_called_once_with(runtime, result)
        pair.verify_outage.assert_called_once_with(runtime, recovery, ('target fixture',), generation,
                                                     key_file=key_file, operator_session='session fixture',
                                                     paired_release=release, result=result)
        self.assertEqual([tuple(call)[:2] for call in events.mock_calls],
            [('timeline.record', ('beforeOutage',)), ('outage', ()), ('timeline.record', ('afterOutage',))])
        self.assertEqual(result, {'localRecoveryRootReadback': 'paired-published',
                                  'localRecoveryIndependentTransportVerified': True,
                                  'localRecoveryFixtureKeyRemoved': True})


if __name__ == '__main__':
    unittest.main()
