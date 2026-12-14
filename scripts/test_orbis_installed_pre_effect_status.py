import ast
import importlib.util
import json
import os
import struct
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
import uuid
from unittest.mock import ANY, MagicMock, Mock, patch


ROOT = Path(__file__).resolve().parents[1]
OFFICIAL = ROOT / 'packages/backend/scripts'


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


DRAFT = load(OFFICIAL / 'orbis-official-draft-pair.py')
TRANSPORT = load(OFFICIAL / 'orbis-official-draft-transport.py')
PRE_EFFECT = load(OFFICIAL / 'orbis-official-pre-effect.py')
IN_APP = load(OFFICIAL / 'orbis-official-in-app-ota.py')
POLICY = load(ROOT / 'scripts/orbis-release-policy.py')
SOURCE_TAG, SOURCE_RUN, SOURCE_COMMIT = ('v0.9.14-beta.1', '47451475378', '8cc206217c0747af9371c06cac0d08dbaf856873')
TARGET_TAG, TARGET_RUN, TARGET_COMMIT = DRAFT.STATUS_TARGET
CONTROLLER = 'a' * 40
WANTED = {'GITHUB_SHA': 'f' * 40, 'DRAFT_RELEASE_COMMIT': SOURCE_COMMIT,
          'DRAFT_UPGRADE_CASE': 'installed-source-selection-status',
          'DRAFT_BRIDGE_TAG': SOURCE_TAG, 'DRAFT_BRIDGE_RUN': SOURCE_RUN,
          'DRAFT_TARGET_TAG': TARGET_TAG, 'DRAFT_TARGET_RUN': TARGET_RUN,
          'DRAFT_SENTINEL_PACKAGE_RUN': '47445835977', 'DRAFT_STAGED_TARGET': 'false'}


def require(condition, code='test-refused'):
    if not condition:
        raise ValueError(code)


class InstalledStatusSelectionTests(unittest.TestCase):
    def test_only_exact_staged_source_and_distinct_published_target_are_admitted(self):
        for case in DRAFT.INSTALLED_STATUS_CASES:
            with self.subTest(case=case):
                self.assertEqual(DRAFT.selection({**WANTED, 'DRAFT_UPGRADE_CASE': case}),
                                 (SOURCE_COMMIT, ((SOURCE_TAG, '4.12.0', int(SOURCE_RUN)),
                                                  (TARGET_TAG, '4.12.0', int(TARGET_RUN)))))
        for change in ({'DRAFT_TARGET_TAG': SOURCE_TAG}, {'DRAFT_BRIDGE_RUN': TARGET_RUN, 'DRAFT_TARGET_RUN': SOURCE_RUN},
                       {'DRAFT_RELEASE_COMMIT': CONTROLLER},
                       {'DRAFT_SENTINEL_PACKAGE_RUN': '47369105432'}, {'DRAFT_STAGED_TARGET': 'true'}):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, 'installed-status-publisher-scope-refused'):
                DRAFT.selection({**WANTED, **change})

    def test_admitted_publishers_require_matching_sentinel_runs(self):
        for case in DRAFT.INSTALLED_STATUS_CASES:
            for (tag, run, commit), expected in DRAFT.STATUS_SOURCE_SENTINEL_RUNS.items():
                for sentinel_run in DRAFT.STATUS_SOURCE_SENTINEL_RUNS.values():
                    with self.subTest(case=case, run=run, sentinel_run=sentinel_run):
                        candidate = {**WANTED, 'DRAFT_UPGRADE_CASE': case, 'DRAFT_BRIDGE_TAG': tag,
                                     'DRAFT_BRIDGE_RUN': run, 'DRAFT_RELEASE_COMMIT': commit,
                                     'DRAFT_SENTINEL_PACKAGE_RUN': sentinel_run}
                        if sentinel_run == expected:
                            self.assertEqual(DRAFT.selection(candidate)[0], commit)
                        else:
                            with self.assertRaisesRegex(ValueError, 'installed-status-publisher-scope-refused'):
                                DRAFT.selection(candidate)

    def test_superseded_same_tag_publishers_cannot_be_replayed_or_mixed_with_current_pins(self):
        previous = (
            ('47402992308', 'aceff59aa71b314c9b0f8dd157bd42e1f67dec9c'),
            ('47410408022', '94e5a91ef0cad7f5f3a9d461fe992b39ac9ea95c'),
            ('47421350880', '311b8482c108c19ceb7efa982efc70703f6e0db3'),
        )
        for case in DRAFT.INSTALLED_STATUS_CASES:
            for run, commit in previous:
                for candidate_run, candidate_commit in ((run, commit), (run, SOURCE_COMMIT), (SOURCE_RUN, commit)):
                    with self.subTest(case=case, run=candidate_run, commit=candidate_commit), self.assertRaisesRegex(
                        ValueError, 'installed-status-publisher-scope-refused'
                    ):
                        DRAFT.selection({**WANTED, 'DRAFT_UPGRADE_CASE': case, 'DRAFT_BRIDGE_RUN': candidate_run,
                                         'DRAFT_RELEASE_COMMIT': candidate_commit})

    def test_retained_pins_cannot_cross_the_staged_and_published_roles(self):
        source = [SOURCE_TAG, SOURCE_COMMIT, 'sha256:' + 'b' * 64, '4.12.0', int(SOURCE_RUN)]
        target = [TARGET_TAG, TARGET_COMMIT, 'sha256:' + 'c' * 64, '4.12.0', int(TARGET_RUN)]
        transport = SimpleNamespace(require=require, read=Mock(return_value=json.dumps([source, target])),
                                    private_directory=lambda path: path)
        with patch.dict(os.environ, WANTED, clear=True):
            self.assertEqual(DRAFT.pins(transport), (tuple(source), tuple(target)))
            for left, right in ((target, source), (source, [target[0], source[1], *target[2:]]),
                                (source, [target[0], CONTROLLER, *target[2:]])):
                transport.read.return_value = json.dumps([left, right])
                with self.assertRaises(ValueError):
                    DRAFT.pins(transport)

    def test_historical_cases_keep_their_original_scope(self):
        historical = {**WANTED, 'DRAFT_UPGRADE_CASE': 'source-selection-recovery',
                      'DRAFT_BRIDGE_TAG': 'v0.9.2-beta.10', 'DRAFT_TARGET_TAG': 'v0.9.2-beta.11'}
        self.assertEqual(DRAFT.selection(historical)[1][0][1], '4.10.1')
        with self.assertRaises(ValueError):
            DRAFT.selection({**historical, 'DRAFT_STAGED_TARGET': 'true'})

    def test_product_channel_validation_enforces_the_current_downgrade_floor(self):
        code = ast.parse((ROOT / 'scripts/orbis-host-service.py').read_bytes())
        host = next(node for node in code.body if isinstance(node, ast.ClassDef) and node.name == 'HostService')
        method = next(node for node in host.body if isinstance(node, ast.FunctionDef) and node.name == 'validate_channel_plan')
        scope = {'POLICY': POLICY}
        exec(compile(ast.Module(body=[method], type_ignores=[]), 'exact-product-channel-validator', 'exec'), scope)
        validate = scope['validate_channel_plan']
        validate(None, {'channel': 'nightly'}, {'tag': 'v0.9.15-beta.1'}, {'tag': 'v0.9.14'}, False)
        with self.assertRaisesRegex(ValueError, 'Nightly downgrades'):
            validate(None, {'channel': 'nightly'}, {'tag': SOURCE_TAG}, {'tag': TARGET_TAG}, False)
        with self.assertRaisesRegex(ValueError, 'choose a different published release'):
            validate(None, {'channel': 'nightly'}, {'tag': SOURCE_TAG}, {'tag': SOURCE_TAG}, False)


class InstalledUpdateDownloadTests(unittest.TestCase):
    def setUp(self):
        self.source = ('v0.9.14-beta.2', SOURCE_COMMIT, 'sha256:' + 'b' * 64, '4.12.0')
        self.target = ('v0.9.14-beta.3', TARGET_COMMIT, 'sha256:' + 'c' * 64, '4.12.0')
        self.plan_id = str(uuid.uuid4())
        self.review = {'planId': self.plan_id, 'currentTag': self.source[0], 'targetTag': self.target[0],
                       'targetDigest': self.target[2], 'canDownload': True}
        self.runtime = SimpleNamespace(require=require, http=Mock(), Refused=RuntimeError)

    def accept(self, *responses):
        accepted = {'jobId': self.plan_id, 'state': 'running'}
        self.runtime.http.side_effect = [(body, {}) for body in (self.review, *responses, accepted)]
        with patch.object(IN_APP.time, 'sleep'):
            return IN_APP.accept(self.runtime, 'operator', self.source, self.target)

    def test_verified_download_precedes_single_apply_for_same_plan(self):
        self.assertEqual(self.accept({'state': 'downloading'}, {'state': 'ready'}), self.plan_id)
        calls = self.runtime.http.call_args_list
        self.assertEqual([call.args for call in calls], [('POST', IN_APP.HOST + '/' + action)
                         for action in ('plan', 'download', 'download', 'apply')])
        for call in calls[1:]:
            self.assertEqual(call.kwargs['body'], {'planId': self.plan_id})
            self.assertEqual(call.kwargs['cookie'], 'operator')

    def test_failed_or_invalid_download_never_applies(self):
        for result in ({'state': 'failed'}, {'state': 'complete'}, None):
            self.runtime.http.reset_mock()
            with self.subTest(result=result), self.assertRaisesRegex(ValueError, 'ota-download-not-verified'):
                self.accept(result)
            self.assertEqual(self.runtime.http.call_count, 2)

    def test_expired_review_cannot_apply_late_download(self):
        with patch.object(IN_APP.time, 'monotonic', side_effect=[0, 1, 901]), self.assertRaisesRegex(
                ValueError, 'ota-download-review-expired'):
            self.accept({'state': 'ready'})
        self.assertEqual(self.runtime.http.call_count, 2)

    def test_older_host_without_advance_download(self):
        del self.review['canDownload']
        self.assertEqual(self.accept(), self.plan_id)
        self.assertEqual(self.runtime.http.call_count, 2)


class InstalledStatusDowngradeRouteTests(unittest.TestCase):
    def test_real_downgrade_routes_are_used_without_force_or_channel_change(self):
        plan_id = str(uuid.uuid4())
        source = (SOURCE_TAG, SOURCE_COMMIT, 'sha256:' + 'b' * 64, '4.12.0')
        target = (TARGET_TAG, TARGET_COMMIT, 'sha256:' + 'c' * 64, '4.12.0')
        review = {'planId': plan_id, 'currentTag': SOURCE_TAG, 'targetTag': TARGET_TAG, 'targetDigest': target[2],
                  'operation': 'downgrade', 'returnToStable': False, 'forced': False, 'backupPolicy': 'none', 'canDownload': True}
        calls = Mock(side_effect=[(review, {}), ({'jobId': plan_id, 'state': 'running'}, {})])
        runtime = SimpleNamespace(require=require, http=calls, Refused=RuntimeError)
        def before_apply(reviewed):
            self.assertEqual(reviewed, plan_id)
            self.assertEqual(calls.call_count, 1)

        self.assertEqual(IN_APP.accept(runtime, 'operator', source, target, reviewed_downgrade=True,
                                      before_apply=before_apply), plan_id)
        planned, applied = calls.call_args_list
        self.assertEqual(planned.args, ('POST', IN_APP.HOST + '/downgrade/plan'))
        self.assertEqual(planned.kwargs['body'], {'tag': TARGET_TAG})
        self.assertEqual(applied.args, ('POST', IN_APP.HOST + '/downgrade/apply'))
        self.assertEqual(applied.kwargs['body'], {'planId': plan_id})
        for alternate in ({'forced': True}, {'returnToStable': True}, {'backupPolicy': 'automatic'}):
            with self.subTest(alternate=alternate), self.assertRaisesRegex(ValueError, 'ota-nightly-downgrade-review-invalid'):
                calls.side_effect = [({**review, **alternate}, {})]
                IN_APP.accept(runtime, 'operator', source, target, reviewed_downgrade=True)


class InstalledStatusTransportTests(unittest.TestCase):
    def setUp(self):
        self.socket = MagicMock()
        self.connection = self.socket.return_value.__enter__.return_value
        self.connection.getsockopt.return_value = struct.pack('3i', 4321, 0, 0)
        self.runtime = SimpleNamespace(load=Mock(return_value=SimpleNamespace(SOCKET_FILE=Path('/test/host.sock'))),
                                       require=require, Refused=ValueError)
        self.result = {}
        self.now = 10.0
        self.enterContext(patch.object(PRE_EFFECT.socket, 'socket', self.socket))
        self.enterContext(patch.object(PRE_EFFECT.socket, 'SO_PEERCRED', 17, create=True))
        self.enterContext(patch.object(PRE_EFFECT.time, 'monotonic', lambda: self.now))

    def read(self):
        return PRE_EFFECT.read_settling_status(self.runtime, self.result, expected_pid=4321)

    def test_authenticates_one_get_and_records_strict_frontend_budget(self):
        for elapsed, within_ui in ((3.4, True), (3.5, False), (4.0, False)):
            with self.subTest(elapsed=elapsed):
                self.connection.reset_mock()
                self.now = 10.0

                def response():
                    self.now += elapsed
                    yield b'HTTP/1.0 200 OK\r\n\r\n{"job":{"state":"failed"}}'
                    yield b''
                self.connection.recv.side_effect = response()
                self.assertEqual(self.read(), {'job': {'state': 'failed'}})
                self.connection.sendall.assert_called_once_with(b'GET /v1/status HTTP/1.0\r\nHost: localhost\r\n\r\n')
                self.assertEqual(self.result['installedStatusElapsedMs'], round(elapsed * 1000))
                self.assertIs(self.result['installedStatusWithinUiBudget'], within_ui)

    def test_invalid_peer_is_refused_before_get(self):
        self.connection.getsockopt.return_value = struct.pack('3i', 4321, 1000, 0)
        with self.assertRaisesRegex(ValueError, 'installed-status-host-peer-refused'):
            self.read()
        self.connection.sendall.assert_not_called()

    def test_timeout_does_not_retry_or_claim_a_status_response(self):
        self.connection.recv.side_effect = TimeoutError('private detail')
        with self.assertRaisesRegex(ValueError, 'installed-status-transport-refused'):
            self.read()
        self.connection.sendall.assert_called_once()
        self.assertEqual(self.result['installedStatusTransport'], {'stage': 'response', 'outcome': 'timeout'})
        self.assertNotIn('installedStatusWithinUiBudget', self.result)


class InstalledSourceSelectionHoldTests(unittest.TestCase):
    def test_waits_only_for_the_marked_source_child_of_the_claimed_parent(self):
        root = Path(self.enterContext(TemporaryDirectory())).resolve()
        state = root / 'state'
        operation = str(uuid.uuid4())
        invocation = 'a' * 32
        unit = f'orbis-upgrade-{operation}.service'
        source = (SOURCE_TAG, SOURCE_COMMIT, 'sha256:' + 'b' * 64)
        target = (TARGET_TAG, TARGET_COMMIT, 'sha256:' + 'c' * 64)
        scope = state / 'component-upgrades' / operation
        scope.mkdir(parents=True)
        request = 'd' * 64
        job = {'id': operation, 'state': 'running', 'worker': {'unit': unit, 'requestSha256': request}}
        for name, pin in (('current', source), ('target', target)):
            job[name] = dict(zip(('tag', 'commit', 'digest'), pin))
        claim = {'schema': 'orbis.host-upgrade-claim.v1', 'pid': os.getppid(),
                 'invocationId': invocation, 'unit': unit, 'requestSha256': request}
        for location, value in ((state / 'job.json', job), (scope / 'claim.json', claim)):
            location.write_text(json.dumps(value))
            location.chmod(0o600)
        argv = [str(scope / 'bootstrap/scripts/orbis-host-upgrade-launcher.py'),
                'source-check', operation, '--state-dir', str(state)]
        with (patch.multiple(TRANSPORT, WORK=root, STATE=state),
              patch.dict(os.environ, {'DRAFT_UPGRADE_CASE': 'installed-source-selection-status', 'INVOCATION_ID': invocation}),
              patch.object(TRANSPORT.time, 'sleep') as sleep,
              patch.object(TRANSPORT.time, 'monotonic', side_effect=(0, 1, 26))):
            TRANSPORT.hold_exact_source_child(argv)
            sleep.assert_not_called()
            with TRANSPORT.hold_source_selection(operation, source, target):
                TRANSPORT.hold_exact_source_child([argv[0], 'run', *argv[2:]])
                sleep.assert_not_called()
                with patch.object(TRANSPORT.os, 'getppid', return_value=claim['pid'] + 1):
                    with self.assertRaises(ValueError):
                        TRANSPORT.hold_exact_source_child(argv)
                sleep.assert_not_called()
                TRANSPORT.hold_exact_source_child(argv)
                sleep.assert_called_once_with(0.025)
            self.assertFalse((root / TRANSPORT.SOURCE_HOLD).exists())



class InstalledStatusReadbackTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.directory = self.folder / 'operation'
        self.directory.mkdir()
        data = self.directory / PRE_EFFECT.PREPARATION
        data.write_bytes(b'retained source record')
        self.records = {data.name: 'record-sha'}
        self.operation = 'accepted-operation'
        self.frame = {'pid': 4321}
        self.snapshot = self.folder / 'snapshot'
        self.source = (SOURCE_TAG, SOURCE_COMMIT, 'sha256:' + 'b' * 64, '4.12.0', int(SOURCE_RUN))
        self.target = (TARGET_TAG, TARGET_COMMIT, 'sha256:' + 'c' * 64, '4.12.0', int(TARGET_RUN))
        self.job = {'id': self.operation, 'state': 'running', 'snapshot': str(self.snapshot), 'worker': {'schema': 'fixture'},
                    'current': self.source[:3], 'target': self.target[:3], 'channelState': {'channel': 'nightly'},
                    'returnToStable': False}
        self.result = {'preEffectInterruption': {'sent': True, 'operation': self.operation, 'case': 'source-selection',
                                                'records': self.records}}
        supervisor = SimpleNamespace(observe_quiescence=Mock(), UpgradeSupervisionError=ValueError,
                                     UNITS=self.folder, reconciliation_unit_name=lambda _: 'reconcile.service')
        self.bootstrap = SimpleNamespace(verify_original_claim=Mock(), directory=self.directory,
                                         original_frame=self.frame, supervision=supervisor)
        self.launcher = SimpleNamespace(absent=lambda path: not os.path.lexists(path), Files=Mock(),
                                        ReconciliationBootstrap=Mock(return_value=self.bootstrap),
                                        read_file=lambda path: path.read_bytes())
        self.service = SimpleNamespace(read_private=lambda _: dict(self.job),
                                       UPDATE=SimpleNamespace(journal_path=lambda _: self.folder / 'journal'))

        def status(_source, *, status_reader):
            self.assertEqual(self.job['state'], 'running')
            self.result['installedStatusWithinUiBudget'] = True
            self.job.update(state='failed', finishedAt=1, preEffectAborted=True, maintenanceSettled=False, message=
                            'The update stopped before component installation. The original release is intact.')
            return {'workerExitObservationAccepted': True, 'job': {'id': self.operation, 'state': 'recovering'}}

        self.runtime = SimpleNamespace(STATE=self.folder, HOST=self.folder, require=require, sha=lambda _: 'record-sha',
                                       session=Mock(return_value='operator'), build=Mock(), app_data=Mock(return_value='marker'),
                                       run=Mock(return_value='proxy original'), DOCKER=['docker'], http=Mock(),
                                       check_host=Mock(side_effect=status), reconcile_interruption=Mock())
        modules = {'orbis-host-upgrade-launcher': self.launcher, 'orbis-host-service': self.service}
        self.runtime.load = Mock(side_effect=lambda name, location: modules[name])
        self.witness = self.enterContext(patch.object(PRE_EFFECT, 'read_witness', return_value=(
            self.operation, self.frame, self.records)))
        self.generation = self.enterContext(patch.object(PRE_EFFECT, 'installed_generation', return_value='original-generation'))
        self.enterContext(patch.object(PRE_EFFECT, 'boundary_paths', return_value=(PRE_EFFECT.PREPARATION,)))
        self.sleep = self.enterContext(patch.object(PRE_EFFECT.time, 'sleep', side_effect=self.settle_maintenance))

    def settle_maintenance(self, _):
        self.job['maintenanceSettled'] = True

    def verify(self):
        PRE_EFFECT.verify_installed_status(self.runtime, self.source, self.target, self.result, {},
                                           'app', 'marker', 'proxy original', 'original-generation', {},
                                           operation=self.operation)

    def test_status_triggers_the_existing_job_with_read_only_durable_polling(self):
        self.verify()
        self.runtime.check_host.assert_called_once_with(self.source, status_reader=ANY)
        self.runtime.reconcile_interruption.assert_not_called()
        self.bootstrap.supervision.observe_quiescence.assert_called_once()
        self.witness.assert_called_once()
        self.assertEqual(self.witness.call_args.kwargs, {'stopped': True, 'backup_policy': 'none', 'acknowledged_start': True})
        self.sleep.assert_called_once_with(0.1)
        self.assertTrue(self.result['firstStatusTriggeredAcceptedJob'])
        self.assertTrue(self.result['preEffectTerminalVerified'])
        self.assertTrue(self.result['reconciliationDispatchAbsent'])

    def test_already_settled_or_interrupted_jobs_cannot_prove_first_status_effect(self):
        for state in ('failed', 'interrupted'):
            self.job['state'] = state
            with self.subTest(state=state), self.assertRaisesRegex(ValueError, 'pre-effect-status-job-already-observed'):
                self.verify()
        self.runtime.check_host.assert_not_called()

    def test_reconciliation_unit_and_changed_boundary_refuse_before_status(self):
        unit = self.folder / 'reconcile.service'
        unit.touch()
        with self.assertRaisesRegex(ValueError, 'pre-effect-status-boundary-changed'):
            self.verify()
        unit.unlink()
        self.witness.return_value = None
        with self.assertRaisesRegex(ValueError, 'pre-effect-status-running-witness-refused'):
            self.verify()
        self.runtime.check_host.assert_not_called()

    def test_status_response_without_its_own_observation_admission_is_insufficient(self):
        self.runtime.check_host.side_effect = None
        self.runtime.check_host.return_value = {'job': {'id': self.operation, 'state': 'failed'}}
        with self.assertRaisesRegex(ValueError, 'pre-effect-installed-status-observation-refused'):
            self.verify()
        self.assertNotIn('firstStatusTriggeredAcceptedJob', self.result)
        self.runtime.reconcile_interruption.assert_not_called()

    def test_fast_acknowledgement_is_insufficient_if_publicly_terminal_before_cleanup(self):
        status = self.runtime.check_host.side_effect

        def premature(source, *, status_reader):
            observed = status(source, status_reader=status_reader)
            observed['job']['state'] = 'failed'
            return observed

        self.runtime.check_host.side_effect = premature
        with self.assertRaisesRegex(ValueError, 'pre-effect-installed-status-premature-terminal'):
            self.verify()
        self.sleep.assert_not_called()
        self.assertNotIn('preEffectTerminalVerified', self.result)

    def test_late_acknowledgement_is_refused_before_polling(self):
        status = self.runtime.check_host.side_effect

        def slow(source, *, status_reader):
            observed = status(source, status_reader=status_reader)
            self.result['installedStatusWithinUiBudget'] = False
            return observed

        self.runtime.check_host.side_effect = slow
        with self.assertRaisesRegex(ValueError, 'installed-status-ui-budget-exceeded'):
            self.verify()
        self.sleep.assert_not_called()
        self.assertNotIn('preEffectTerminalVerified', self.result)

    def test_return_to_stable_transition_cannot_substitute_for_a_nightly_review(self):
        self.job['returnToStable'] = True
        with self.assertRaisesRegex(ValueError, 'pre-effect-status-nightly-review-refused'):
            self.verify()
        self.runtime.check_host.assert_not_called()

    def test_unsettled_maintenance_is_insufficient(self):
        status = self.runtime.check_host.side_effect

        def incomplete(source, *, status_reader):
            observed = status(source, status_reader=status_reader)
            self.job['overlayCleanupRequired'] = True
            return observed

        self.runtime.check_host.side_effect = incomplete
        with self.assertRaisesRegex(ValueError, 'pre-effect-installed-status-terminal-refused'):
            self.verify()
        self.assertNotIn('preEffectTerminalVerified', self.result)
