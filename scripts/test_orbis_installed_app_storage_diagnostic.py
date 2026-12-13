"""The installed rehearsal reports only bounded, read-only storage evidence."""

import ast
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parent.parent
HARNESS = ROOT / 'packages/backend/scripts/orbis-official-store-cli.py'
APP = 'orbis-cli-probe:orbis-qa'
REQUEST = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
STAGE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeef'
HOST_SOURCE = '/fixture-host/app-data/orbis-qa/orbis-cli-probe/data'


def encode(obj):
    return json.dumps(obj, separators=(',', ':')).encode()


def digest(value):
    return sha256(value).hexdigest()


def private(directory, name, body):
    path = directory / name
    path.write_bytes(body)
    path.chmod(0o600)
    return path


FAKE_HOST = r"""
const fixtureHttp = require('node:http');
const fixtureFs = require('node:fs');
const fixtureCrypto = require('node:crypto');
const {EventEmitter} = require('node:events');
const values = JSON.parse(process.env.FIXTURE_WITNESS);
const fixtureMode = process.env.FIXTURE_MODE;
const realLstat = fixtureFs.lstatSync;
const realPath = fixtureFs.realpathSync;
const realOpenDir = fixtureFs.opendirSync;
const uid = BigInt(process.getuid());
fixtureFs.realpathSync = (location, options) => ['/run/orbis', '/var/run', values.containerPath].includes(location)
  ? location : realPath(location, options);
fixtureFs.opendirSync = (location, options) => location === values.containerPath
  ? {readSync: () => null, closeSync: () => {}} : realOpenDir(location, options);
fixtureFs.lstatSync = (location, options) => {
  if (location === '/run/orbis') return {isDirectory: () => true, uid, mode: 0o700n};
  if (location === '/run/orbis/host.sock') return {isSocket: () => true, uid, nlink: 1n, mode: 0o600n};
  if (location === '/var/run/docker.sock') return {isSocket: () => true, dev: 11n, ino: 12n, uid: 0n, nlink: 1n, mode: 0o660n};
  if (location === values.containerPath) return {isDirectory: () => true, dev: 21n, ino: 22n, uid: 0n, gid: 0n, mode: 0o777n};
  return realLstat(location, options);
};
let originReads = 0;
fixtureHttp.request = (options, callback) => {
  if (options.socketPath !== '/run/orbis/host.sock' || options.method !== 'POST' ||
      options.path !== '/v1/app-storage/observe' || options.headers.Host !== 'orbis') process.exit(3);
  const request = new EventEmitter();
  request.end = payload => {
    if (fixtureMode === 'no-probe') process.exit(4);
    const input = JSON.parse(payload);
    if (input.appUrn !== values.appUrn || !/^[a-f0-9]{64}$/.test(input.nonce) || Object.keys(input).length !== 2) process.exit(5);
    const record = {...values, schema: 'orbis.app-storage-observation.v1', nonce: input.nonce};
    const origin = options.headers['X-Orbis-App-Storage-Retention'] === 'origin-v1';
    if (origin) {
      originReads++;
      record.retainedOriginControllers = [];
      if (originReads === 2 && fixtureMode === 'direct-drift') record.mountTablesSha256 = 'e'.repeat(64);
    }
    const stable = value => Array.isArray(value) ? value.map(stable) :
      value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
    const signature = fixtureCrypto.createHash('sha256').update(record.schema + '\n' + JSON.stringify(stable(record))).digest('hex');
    const refused = fixtureMode === 'refused' || origin && fixtureMode === 'direct-origin-refused';
    const reply = refused ? Buffer.from('{"internal":"fixture-secret-should-stay-private"}') :
      Buffer.from(JSON.stringify({...record, bindingSha256: signature}));
    const response = new EventEmitter();
    response.statusCode = refused ? 409 : 200;
    response.headers = {'content-length': String(reply.length), 'content-type': 'application/json'};
    response.destroy = () => {};
    callback(response);
    if (fixtureMode === 'guard-drift') fixtureFs.appendFileSync(process.env.FIXTURE_GUARD, ' ');
    response.emit('data', reply);
    response.emit('end');
  };
  return request;
};
"""


@unittest.skipUnless(shutil.which('node'), 'Node is needed to execute the same installed diagnostic script')
class InstalledStorageDiagnosticTests(unittest.TestCase):
    def setUp(self):
        resource = tempfile.TemporaryDirectory()
        self.addCleanup(resource.cleanup)
        self.directory = Path(resource.name).resolve()
        self.staged = self.directory / f'update-{STAGE}'
        self.staged.mkdir(mode=0o700)
        self.fields = {'appUrn': APP, 'daemonSha256': 'b' * 64,
                       'dockerSocket': {'device': '11', 'inode': '12'},
                       'hostBasePath': '/fixture-host/app-data', 'hostPath': str(Path(HOST_SOURCE).parent),
                       'containerPath': '/app-data/orbis-qa/orbis-cli-probe',
                       'directory': {'device': '21', 'inode': '22', 'uid': 0, 'gid': 0, 'mode': 0o777},
                       'mountTablesSha256': 'c' * 64}
        self.digest = digest(encode(self.fields))
        tree = ast.parse(HARNESS.read_text())
        self.script = next(ast.literal_eval(node.value) for node in tree.body
                           if isinstance(node, ast.Assign) and getattr(node.targets[0], 'id', None) == 'STAGE_READBACK')

    def readback(self, mode, *, seed='pending', create=False, allocated=True, has_context=True):
        generic = {'version': 2, 'id': STAGE, 'appUrn': APP, 'requestId': REQUEST, 'phase': 'target-ready', 'revision': 7}
        pull_configuration = {'services': {'web': {'volumes': [
            {'type': 'bind', 'source': HOST_SOURCE, 'target': '/ota-data', 'bind': {'create_host_path': False}}]}},
            'x-orbis-fresh-active-services': ['web']}
        document = {**generic, 'freshPreparation': {'storageSha256': self.digest, 'pullPlan': {
                        'sha256': digest(encode(pull_configuration)), 'configuration': pull_configuration}},
                    'freshInstall': {'phase': 'allocating', 'createAttempted': create, 'seed': seed, 'containers': [],
                                     'storageSha256': self.digest},
                    'prepared': {'entries': [{'name': 'docker-compose.yml'}, {'name': 'data', 'directory': True}]},
                    'context': {'purpose': 'fresh-install'}, 'pulledImages': {'imageIds': {'web': 'sha256:' + 'd' * 64}}}
        if not allocated:
            del document['freshInstall']
        if not has_context:
            del document['context']
        journal = encode(document)
        private(self.staged, 'journal.json', journal)
        guard = private(self.directory, digest(APP.encode()) + '.update.json', encode({**generic, 'journalSha256': digest(journal)}))
        env = {'PATH': os.defpath, 'ORBIS_HOST_SOCKET': '/run/orbis/host.sock', 'FIXTURE_WITNESS': encode(self.fields).decode(),
               'FIXTURE_MODE': mode, 'FIXTURE_GUARD': str(guard)}
        result = subprocess.run([shutil.which('node'), '-e', FAKE_HOST + self.script, REQUEST,
                                 str(self.directory), APP, HOST_SOURCE], env=env, capture_output=True, timeout=8, check=True)
        self.assertNotIn(b'fixture-secret-should-stay-private', result.stdout + result.stderr)
        self.assertNotIn(HOST_SOURCE.encode(), result.stdout + result.stderr)
        self.assertNotIn(self.digest.encode(), result.stdout + result.stderr)
        return json.loads(result.stdout)

    def test_pending_seed_and_post_failure_witness_can_match_both_retained_hashes(self):
        actual = self.readback('success')
        self.assertEqual(actual['readback'], 'bound')
        self.assertEqual(actual['freshSeed'], 'pending')
        self.assertTrue(actual['preparedDataRoot'])
        self.assertEqual(actual['preparedDataEntryCount'], 1)
        self.assertEqual(actual['storageWitnessReadback'], {'checked': True, 'hostStatus': 200, 'metadataBound': True,
            'hostPathMatches': True, 'directoryMatches': True, 'engineSocketMatches': True, 'preparationStorageMatches': True,
            'allocationStorageMatches': True})

    def test_pre_allocation_refusal_can_read_the_preparation_witness(self):
        actual = self.readback('success', allocated=False)
        self.assertEqual(actual['readback'], 'bound')
        self.assertNotIn('freshPhase', actual)
        self.assertEqual(actual['storageWitnessReadback'], {'checked': True, 'hostStatus': 200, 'metadataBound': True,
            'hostPathMatches': True, 'directoryMatches': True, 'engineSocketMatches': True, 'preparationStorageMatches': True,
            'allocationStorageMatches': False})

    def test_pre_allocation_without_bound_context_does_not_probe(self):
        actual = self.readback('no-probe', allocated=False, has_context=False)
        self.assertEqual(actual['readback'], 'bound')
        self.assertNotIn('storageWitnessReadback', actual)

    def test_host_refusal_and_seed_intent_are_reported_without_response_body(self):
        actual = self.readback('refused', seed='intent')
        self.assertEqual(actual['freshSeed'], 'intent')
        self.assertEqual(actual['storageWitnessReadback'], {'checked': True, 'hostStatus': 409})

    def test_changed_guard_and_already_attempted_create_have_bounded_different_outcomes(self):
        self.assertEqual(self.readback('guard-drift'), {'readback': 'unverified'})
        actual = self.readback('no-probe', create=True, seed='ready')
        self.assertEqual(actual['freshSeed'], 'ready')
        self.assertNotIn('storageWitnessReadback', actual)


    def without_journal(self, mode, *, requested=True):
        identity = {'id': 'a' * 64, 'imageId': 'sha256:' + 'b' * 64, 'startedAt': 'fixture-controller-start'}
        values = {**self.fields, 'controller': identity}
        env = {'PATH': os.defpath, 'ORBIS_HOST_SOCKET': '/run/orbis/host.sock',
               'FIXTURE_WITNESS': encode(values).decode(), 'FIXTURE_MODE': mode}
        arguments = [shutil.which('node'), '-e', FAKE_HOST + self.script, REQUEST, str(self.directory), APP, HOST_SOURCE]
        if requested:
            arguments.append(encode({'active': identity}).decode())
        proc = subprocess.run(arguments, env=env, capture_output=True, timeout=8, check=True)
        for private in ('fixture-secret-should-stay-private', HOST_SOURCE, identity['id'], identity['startedAt']):
            self.assertNotIn(private.encode(), proc.stdout + proc.stderr)
        return json.loads(proc.stdout)

    def test_direct_no_journal_compares_repeated_valid_origin_bindings(self):
        for mode, expected in (('direct-valid', True), ('direct-drift', False)):
            with self.subTest(mode=mode):
                result = self.without_journal(mode)
                self.assertEqual(result['readback'], 'absent')
                readback = result['preJournalStorageWitness']
                self.assertTrue(readback['originV1']['activeControllerMatches'])
                self.assertTrue(readback['originV1']['directoryMatches'])
                self.assertEqual(readback['originV1']['retainedCount'], 0)
                self.assertNotIn('exactRetainedPriorMatches', readback['originV1'])
                self.assertIs(readback['originV1BindingUnchanged'], expected)

    def test_direct_no_journal_distinguishes_origin_refusal_without_automatic_probe(self):
        self.assertEqual(self.without_journal('no-probe', requested=False), {'readback': 'absent'})
        readback = self.without_journal('direct-origin-refused')['preJournalStorageWitness']
        self.assertEqual(readback['legacy']['hostStatus'], 200)
        self.assertEqual(readback['originV1']['hostStatus'], 409)
        self.assertEqual(readback['repeatedOriginV1']['hostStatus'], 409)
        self.assertNotIn('originV1BindingUnchanged', readback)


if __name__ == '__main__':
    unittest.main()
