import ast
import importlib.util
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
import uuid
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[1]
OFFICIAL = ROOT / 'packages/backend/scripts'


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


DRAFT = load(OFFICIAL / 'orbis-official-draft-pair.py')
PRE_EFFECT = load(OFFICIAL / 'orbis-official-pre-effect.py')
IN_APP = load(OFFICIAL / 'orbis-official-in-app-ota.py')
POLICY = load(ROOT / 'scripts/orbis-release-policy.py')
SOURCE_TAG, SOURCE_RUN, SOURCE_COMMIT = DRAFT.STATUS_SOURCE
TARGET_TAG, TARGET_RUN, TARGET_COMMIT = DRAFT.STATUS_TARGET
CONTROLLER = 'a' * 40
WANTED = {'GITHUB_SHA': 'f' * 40, 'DRAFT_RELEASE_COMMIT': SOURCE_COMMIT,
          'DRAFT_UPGRADE_CASE': 'installed-source-selection-status',
          'DRAFT_BRIDGE_TAG': SOURCE_TAG, 'DRAFT_BRIDGE_RUN': SOURCE_RUN,
          'DRAFT_TARGET_TAG': TARGET_TAG, 'DRAFT_TARGET_RUN': TARGET_RUN,
          'DRAFT_SENTINEL_PACKAGE_RUN': DRAFT.STATUS_SENTINEL_RUN, 'DRAFT_STAGED_TARGET': 'false'}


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

    def test_superseded_same_tag_publishers_cannot_be_replayed_or_mixed_with_current_pins(self):
        previous = (
            ('47402992308', 'aceff59aa71b314c9b0f8dd157bd42e1f67dec9c'),
            ('47410408022', '94e5a91ef0cad7f5f3a9d461fe992b39ac9ea95c'),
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

    def test_product_channel_validation_admits_earlier_stable_and_rejects_same_tag(self):
        code = ast.parse((ROOT / 'scripts/orbis-host-service.py').read_bytes())
        host = next(node for node in code.body if isinstance(node, ast.ClassDef) and node.name == 'HostService')
        method = next(node for node in host.body if isinstance(node, ast.FunctionDef) and node.name == 'validate_channel_plan')
        scope = {'POLICY': POLICY}
        exec(compile(ast.Module(body=[method], type_ignores=[]), 'exact-product-channel-validator', 'exec'), scope)
        validate = scope['validate_channel_plan']
        validate(None, {'channel': 'nightly'}, {'tag': SOURCE_TAG}, {'tag': TARGET_TAG}, False)
        with self.assertRaisesRegex(ValueError, 'choose a different published release'):
            validate(None, {'channel': 'nightly'}, {'tag': SOURCE_TAG}, {'tag': SOURCE_TAG}, False)


class InstalledStatusDowngradeRouteTests(unittest.TestCase):
    def test_real_downgrade_routes_are_used_without_force_or_channel_change(self):
        plan_id = str(uuid.uuid4())
        source = (SOURCE_TAG, SOURCE_COMMIT, 'sha256:' + 'b' * 64, '4.12.0')
        target = (TARGET_TAG, TARGET_COMMIT, 'sha256:' + 'c' * 64, '4.12.0')
        review = {'planId': plan_id, 'currentTag': SOURCE_TAG, 'targetTag': TARGET_TAG, 'targetDigest': target[2],
                  'operation': 'downgrade', 'returnToStable': False, 'forced': False, 'backupPolicy': 'none'}
        calls = Mock(side_effect=[(review, {}), ({'jobId': plan_id, 'state': 'running'}, {})])
        runtime = SimpleNamespace(require=require, http=calls, Refused=RuntimeError)
        self.assertEqual(IN_APP.accept(runtime, 'operator', source, target, reviewed_downgrade=True), plan_id)
        planned, applied = calls.call_args_list
        self.assertEqual(planned.args, ('POST', IN_APP.HOST + '/downgrade/plan'))
        self.assertEqual(planned.kwargs['body'], {'tag': TARGET_TAG})
        self.assertEqual(applied.args, ('POST', IN_APP.HOST + '/downgrade/apply'))
        self.assertEqual(applied.kwargs['body'], {'planId': plan_id})
        for alternate in ({'forced': True}, {'returnToStable': True}, {'backupPolicy': 'automatic'}):
            with self.subTest(alternate=alternate), self.assertRaisesRegex(ValueError, 'ota-nightly-downgrade-review-invalid'):
                calls.side_effect = [({**review, **alternate}, {})]
                IN_APP.accept(runtime, 'operator', source, target, reviewed_downgrade=True)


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

        def status(_source):
            self.assertEqual(self.job['state'], 'running')
            self.job.update(state='failed', finishedAt=1, maintenanceSettled=True, message=
                            'The update stopped before component installation. The original release is intact.')
            return {'job': {'id': self.operation, 'state': 'failed'}}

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

    def verify(self):
        PRE_EFFECT.verify_installed_status(self.runtime, self.source, self.target, self.result, {},
                                           'app', 'marker', 'proxy original', 'original-generation', {},
                                           operation=self.operation)

    def test_status_settles_the_existing_job_without_dispatching_reconciliation(self):
        self.verify()
        self.runtime.check_host.assert_called_once_with(self.source)
        self.runtime.reconcile_interruption.assert_not_called()
        self.bootstrap.supervision.observe_quiescence.assert_called_once()
        self.witness.assert_called_once()
        self.assertEqual(self.witness.call_args.kwargs, {'stopped': True, 'backup_policy': 'none', 'acknowledged_start': True})
        self.assertTrue(self.result['firstStatusSettledAcceptedJob'])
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

    def test_status_response_without_matching_persisted_terminal_is_insufficient(self):
        self.runtime.check_host.side_effect = None
        self.runtime.check_host.return_value = {'job': {'id': self.operation, 'state': 'failed'}}
        with self.assertRaisesRegex(ValueError, 'pre-effect-installed-status-terminal-refused'):
            self.verify()
        self.assertNotIn('firstStatusSettledAcceptedJob', self.result)
        self.runtime.reconcile_interruption.assert_not_called()

    def test_return_to_stable_transition_cannot_substitute_for_a_nightly_review(self):
        self.job['returnToStable'] = True
        with self.assertRaisesRegex(ValueError, 'pre-effect-status-nightly-review-refused'):
            self.verify()
        self.runtime.check_host.assert_not_called()

    def test_unsettled_maintenance_is_insufficient(self):
        status = self.runtime.check_host.side_effect

        def incomplete(source):
            observed = status(source)
            self.job['overlayCleanupRequired'] = True
            return observed

        self.runtime.check_host.side_effect = incomplete
        with self.assertRaisesRegex(ValueError, 'pre-effect-installed-status-terminal-refused'):
            self.verify()
        self.assertNotIn('firstStatusSettledAcceptedJob', self.result)
