"""Contract/refusal checks only; these never invoke Docker or a network."""
from contextlib import contextmanager
import json
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    'official_docker_adoption', Path(__file__).with_name('orbis-official-docker-adoption.py'),
)
subject = importlib.util.module_from_spec(spec)
spec.loader.exec_module(subject)

ORIGINAL = 'a' * 64
SOURCE_ID = 'b' * 64
REVIEW = 'c' * 64
SOURCE = ('v1.0.0', '1' * 40, 'sha256:' + '2' * 64)
TARGET = ('v1.0.1', '3' * 40, 'sha256:' + '4' * 64)
ENV = {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted',
       'GITHUB_REPOSITORY': 'twentylines/orbis', 'GITHUB_REF': 'refs/heads/main',
       'DRAFT_UPGRADE_CASE': 'docker-adoption-single', 'DRAFT_STAGED_TARGET': 'true',
       'DRAFT_RELEASE_COMMIT': TARGET[1]}


class Refused(Exception):
    def __init__(self, message, **evidence):
        super().__init__(message)
        self.evidence = evidence


class Runtime:
    IMAGE = 'ghcr.io/twentylines/orbis'
    DOCKER = ['docker']
    Refused = Refused

    def __init__(self, root):
        self.WORK = root
        self.calls = []
        self.bad_apply = self.bad_backup = self.failed_update = self.preexists = False
        self.n = 0
        self.backup_reads = 0

    @staticmethod
    def require(value, reason):
        if not value:
            raise Refused(reason)

    def check_host(self, target):
        self.calls.append(('check_host', target))

    def build(self, cookie, target):
        self.calls.append(('build', target))

    def run(self, command, **kwargs):
        self.calls.append(('command', command))
        if command[1:3] == ['ps', '-aq']:
            return ORIGINAL if self.preexists else ''
        if command[1:3] == ['network', 'ls']:
            return ''
        if command[1:3] == ['ps', '-q']:
            return ''
        if 'ps' in command and '--no-trunc' in command:
            return ORIGINAL
        if 'exec' in command and 'cat' in command:
            return (self.WORK / 'docker-adoption-single/original-data/marker').read_text()
        if 'exec' in command and 'stat' in command:
            return f'0:{subject.os.getegid()}:640'
        return ''

    def http(self, method, route, **kwargs):
        self.calls.append((method, route, kwargs))
        if route == '/api/marketplace/create':
            return {'slug': 'orbis-qa', 'url': Helper.STORE_URL, 'enabled': True}, []
        if route.endswith('/prepare'):
            return {'requestId': 'd1111111-1111-4111-8111-111111111111'}, []
        if route.endswith('/review'):
            return {'sourceId': SOURCE_ID, 'target': {'urn': subject.URN,
                'installId': 'd1111111-1111-4111-8111-111111111111'}, 'reviewId': REVIEW,
                'storage': [{'sourceId': ORIGINAL, 'sourceType': 'bind'}]}, []
        if route.endswith('/apply'):
            return {'adopted': not self.bad_apply, 'reviewId': REVIEW, 'appUrn': subject.URN,
                    'state': 'stopped', 'sourceRetained': True}, []
        if route.startswith('/api/backups/'):
            self.backup_reads += 1
            added = self.backup_reads > 1 and not self.bad_backup
            return {'total': int(added), 'data': [{'id': 'backup-1', 'size': 1024}] if added else []}, []
        if route.startswith('/api/app-lifecycle/'):
            self.n += 1
            return {'requestId': f'{self.n:08x}-1111-4111-8111-111111111111'}, []
        raise AssertionError((method, route))


class Helper:
    STORE = 'orbis-qa'
    STORE_URL = 'http://orbis-qa-git:9418/orbis-qa.git'

    def __init__(self):
        self.tasks = []
        self.revisions = []
        self.failed_refresh = False

    @staticmethod
    def package_info(app, version):
        return {'id': app, 'version': f'{version}.0.0', 'tipi_version': version}

    def one_task(self, runtime, cookie, request, action, urn):
        self.tasks.append((request, action, urn))
        if action == 'update' and runtime.failed_update:
            raise Refused('task-failed')

    @staticmethod
    def deployment(runtime, cookie, urn, version, latest, image, token):
        return 'e' * 64 if version == 1 else 'f' * 64

    def publish_revision(self, run, tree, bare, revision):
        self.revisions.append(revision)

    def refresh_catalogue(self, runtime, cookie):
        if self.failed_refresh:
            raise Refused('catalogue-refresh-failed')


@contextmanager
def fake_catalogue(runtime, app, source_image, target_image, marker, *, package_writer):
    yield runtime.WORK / 'tree', runtime.WORK / 'bare', ['revision-one', 'revision-two']


class Contracts(unittest.TestCase):
    def setUp(self):
        temp = Path(__file__).parent / '.test-tmp'
        temp.mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=temp)
        self.addCleanup(self.temporary.cleanup)
        self.runtime = Runtime(Path(self.temporary.name))
        self.helper = Helper()

    def run_fixture(self):
        controller = {'reference': f'{self.runtime.IMAGE}@{TARGET[2]}', 'mounts': [],
                      'state': {'Running': False}}
        with patch.object(subject.sys, 'platform', 'linux'), patch.object(subject.os, 'geteuid', return_value=0), \
             patch.object(self.helper, 'catalogue_fixture', fake_catalogue, create=True), \
             patch.object(subject, 'inspect', return_value=controller), \
             patch.object(subject, 'source_readback', return_value={'state': {'ExitCode': 0}}), \
             patch.object(subject, 'discover', return_value=SOURCE_ID), \
             patch.object(subject, 'target_only'):
            return subject.run(self.runtime, self.helper, 'private-session', SOURCE, TARGET, ENV)

    def receipt(self):
        return json.loads((self.runtime.WORK / 'docker-adoption-single/receipt.private.json').read_text())

    def test_real_operator_route_contract_and_return_order(self):
        result = self.run_fixture()
        self.assertTrue(result['passed'])
        http = [row for row in self.runtime.calls if row[0] in ('POST', 'PATCH', 'GET')]
        route = '/api/docker-apps/' + SOURCE_ID + '/adoption/'
        self.assertEqual([(row[0], row[1]) for row in http if '/adoption/' in row[1]],
                         [('POST', route + action) for action in ('prepare', 'review', 'apply')])
        apply = next(row[2]['body'] for row in http if row[1].endswith('/apply'))
        for row in http:
            if row[1].endswith(('/review', '/apply')):
                self.assertIn(201, row[2]['expect'])
        self.assertEqual(apply, {'appUrn': subject.URN, 'installId': 'd1111111-1111-4111-8111-111111111111',
                                'reviewId': REVIEW, 'sourceWritersStopped': True})
        update = next(row for row in http if row[0] == 'PATCH')
        self.assertEqual(update[1], '/api/app-lifecycle/orbis-adoption-probe%3Aorbis-qa/update')
        self.assertEqual(update[2]['body'], {'performBackup': True})
        self.assertEqual([t[1] for t in self.helper.tasks], ['install', 'start', 'update', 'restart', 'stop', 'start'])
        commands = [row[1] for row in self.runtime.calls if row[0] == 'command']
        self.assertIn(['docker', 'start', ORIGINAL], commands)
        self.assertFalse(any('rm' in row or 'down' in row or 'uninstall' in row for row in commands))

    def test_failed_apply_cannot_pass_or_reach_update(self):
        self.runtime.bad_apply = True
        with self.assertRaisesRegex(Refused, 'apply-result'):
            self.run_fixture()
        self.assertFalse(self.receipt()['passed'])
        self.assertEqual(self.receipt()['phase'], 'apply')
        self.assertFalse(any(row[0] == 'PATCH' for row in self.runtime.calls))

    def test_task_failure_cannot_pass(self):
        self.runtime.failed_update = True
        with self.assertRaisesRegex(Refused, 'task-failed'):
            self.run_fixture()
        self.assertFalse(self.receipt()['passed'])
        self.assertFalse(any(row[0] == 'command' and row[1][:2] == ['docker', 'start'] for row in self.runtime.calls))

    def test_missing_backup_cannot_pass(self):
        self.runtime.bad_backup = True
        with self.assertRaisesRegex(Refused, 'normal-update-backup-required'):
            self.run_fixture()
        self.assertFalse(self.receipt()['passed'])

    def test_failed_global_refresh_cannot_pass(self):
        self.helper.failed_refresh = True
        with self.assertRaisesRegex(Refused, 'catalogue-refresh-failed'):
            self.run_fixture()
        self.assertFalse(self.receipt()['passed'])
        self.assertFalse(any(row[0] == 'PATCH' for row in self.runtime.calls))

    def test_existing_original_resource_is_not_reused(self):
        self.runtime.preexists = True
        with self.assertRaisesRegex(Refused, 'original-resource-preexists'):
            self.run_fixture()
        self.assertFalse(any('pull' in row[1] for row in self.runtime.calls if row[0] == 'command'))

    def test_mutable_and_equal_image_refs_refused_before_actions(self):
        for pin in (('v1', '1' * 40, 'latest'), SOURCE):
            with self.assertRaises(Refused):
                subject.pins(self.runtime, SOURCE, pin)
        self.assertEqual(self.runtime.calls, [])

    def test_case_stage_ref_and_release_guards_precede_actions(self):
        for field, value in (('DRAFT_UPGRADE_CASE', 'same-runtime-updates'),
                             ('DRAFT_STAGED_TARGET', 'false'), ('GITHUB_REF', 'refs/heads/other'),
                             ('DRAFT_RELEASE_COMMIT', '9' * 40)):
            with self.subTest(field=field), patch.dict(ENV, {field: value}):
                with self.assertRaises(Refused):
                    self.run_fixture()
                self.assertEqual(self.runtime.calls, [])

    def test_exact_github_sha_fallback(self):
        with patch.dict(ENV, {'DRAFT_RELEASE_COMMIT': '', 'GITHUB_SHA': TARGET[1]}):
            self.assertTrue(self.run_fixture()['passed'])

    def test_package_has_private_bridge_and_never_reseeds_marker(self):
        body = subject.package(self.helper, self.runtime.WORK, subject.APP, 1, f'{self.runtime.IMAGE}@{SOURCE[2]}', 'marker')
        service = body['services']['web']
        self.assertNotIn('network_mode', service)
        self.assertEqual(body['networks'][subject.PRIVATE_NETWORK], {'driver': 'bridge', 'internal': True})
        self.assertIn("readFileSync('/ota-data/marker'", service['command'][0])
        self.assertNotIn('writeFileSync', service['command'][0])
        self.assertIn("process.on('SIGTERM',()=>process.exit(0))", service['command'][0])


if __name__ == '__main__':
    unittest.main()
