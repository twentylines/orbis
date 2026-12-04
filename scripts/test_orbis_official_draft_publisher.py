"""Exercise the credentialless installer proof on the existing draft transport."""
import base64
from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
from io import BytesIO
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import Request


HERE = Path(__file__).resolve().parent
CORE = HERE.parent
FIXTURE = CORE / 'packages/backend/scripts'


def load(name, path):
    module = module_from_spec(spec := spec_from_file_location(name, path))
    spec.loader.exec_module(module)
    return module


transport = load('transport', FIXTURE / 'orbis-official-draft-transport.py')
publisher = load('publisher', FIXTURE / 'orbis-official-paired-publisher.py')
policy = load('policy', CORE / 'scripts/orbis-release-policy.py')
TAG = 'v0.9.14-beta.1'
COMMIT = 'c' * 40
RUN, ATTEMPT = 1234, 2
API = f'https://api.github.com/repos/{transport.REPO}'


def encode(value):
    return json.dumps(value).encode()


def write(directory, name, body):
    file = directory / name
    file.write_bytes(body)
    file.chmod(0o600)


def attestation(assets, *, run=RUN, attempt=ATTEMPT):
    statement = {'predicateType': publisher.PREDICATE, 'subject': assets,
                 'predicate': {'runDetails': {'metadata': {'invocationId': (
                     f'https://github.com/{transport.REPO}/actions/runs/{run}/attempts/{attempt}')}}}}
    return {'bundle': {'dsseEnvelope': {'payload': base64.b64encode(encode(statement)).decode(),
                                        'payloadType': 'application/vnd.in-toto+json'}}}


class DraftCorePublisherTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name).resolve()
        self.release = self.directory / TAG
        self.release.mkdir(mode=0o700)
        self.assets = {name: name.encode() for name in sorted(policy.ASSET_NAMES | {publisher.MANIFEST})}
        for name, body in self.assets.items():
            write(self.release, name, body)
        write(self.release, 'ref.json', encode({'object': {'type': 'commit', 'sha': COMMIT}}))
        self.subjects = [{'name': name, 'digest': {'sha256': sha256(body).hexdigest()}}
                         for name, body in self.assets.items()]
        self.attestation = attestation(self.subjects)
        self.manifest = self.assets[publisher.MANIFEST]
        self.digest = sha256(self.manifest).hexdigest()
        self.url = f'{API}/attestations/sha256:{self.digest}?per_page=10'
        self.fallback = Mock(side_effect=self.unavailable)

    def unavailable(self, *_args, **_kwargs):
        error = HTTPError(self.url, 403, 'fixture anonymous quota', {}, BytesIO())
        error.close()
        raise error

    def runtime(self):
        def require(condition, reason):
            if not condition:
                raise ValueError(reason)

        return SimpleNamespace(REPO=transport.REPO, require=require, sha=lambda contents: sha256(contents).hexdigest())

    def test_exact_attempt_and_all_assets_are_acquired_once(self):
        assets = [{'name': subject['name'], 'digest': 'sha256:' + subject['digest']['sha256']}
                  for subject in self.subjects]
        acquired = Mock(return_value=encode({'attestations': [attestation(self.subjects, attempt=1), self.attestation]}))
        paired = self.directory / 'paired-publisher'
        bundle = publisher.acquire(self.runtime(), paired, acquired, assets, (TAG, COMMIT, None, None, RUN), ATTEMPT)
        acquired.assert_called_once_with('api', self.url.removeprefix('https://api.github.com/'), limit=publisher.MAX_RESPONSE)
        self.assertEqual(json.loads(bundle), self.attestation['bundle'])
        self.assertEqual((paired / 'attestations.jsonl').read_bytes(), bundle)
        self.assertEqual(json.loads((paired / 'selection.json').read_bytes())['bundleSha256'], sha256(bundle).hexdigest())
        acquired.return_value = encode({'attestations': [attestation(self.subjects[:-1])]})
        with self.assertRaisesRegex(ValueError, 'subjects-refused'):
            publisher.fetch_bundle(self.runtime(), acquired, assets, (TAG, COMMIT, None, None, RUN), ATTEMPT)

    def test_old_unmapped_proof_fails_but_exact_replay_reaches_real_policy_checks(self):
        def download(replay):
            def fetch(url, _):
                with replay(Request(url)) as response:
                    return response.read()
            return fetch

        def prepare(fetch):
            work = self.directory / 'verification'
            work.mkdir(exist_ok=True)
            assets = {**{name: body for name, body in self.assets.items() if name != publisher.MANIFEST},
                      'release-manifest.json': self.manifest}
            return policy.prepare_proof(work, Path('/installed/pinned-gh'), fetch, assets, COMMIT)

        replay = transport.replay(self.fallback, transport.routes(self.directory, [TAG]))
        with patch.object(policy, '_trusted_roots') as trusted_roots:
            with self.assertRaisesRegex(policy.PublisherVerificationError, 'proof could not be downloaded'):
                prepare(download(replay))
            trusted_roots.assert_not_called()
        self.fallback.assert_called_once()
        self.fallback.reset_mock()
        write(self.release, transport.CORE_PUBLISHER_RESPONSE, encode({'attestations': [self.attestation]}))
        replay = transport.replay(self.fallback, transport.routes(self.directory, [TAG]))
        with (patch.object(policy, '_trusted_roots', return_value=b'{"tlogs":[{}]}\n') as trusted_roots,
              patch.object(policy, 'run_verifier', return_value=b'[]') as verifier):
            # Real verify_retained refuses the absent trusted verifier result after the replay succeeds.
            with self.assertRaisesRegex(policy.PublisherVerificationError, 'did not pass signature verification'):
                prepare(download(replay))
            trusted_roots.assert_called_once()
        call = verifier.call_args.args[0]
        self.assertIn('--bundle', call)
        self.assertIn('--custom-trusted-root', call)
        self.assertEqual((self.directory / 'verification' / 'attestations.jsonl').read_bytes(),
                         (json.dumps(self.attestation['bundle'], separators=(',', ':')) + '\n').encode())
        self.fallback.assert_not_called()

    def test_unselected_digest_or_method_never_gets_replayed_proof(self):
        body = encode({'attestations': [self.attestation]})
        write(self.release, transport.CORE_PUBLISHER_RESPONSE, body)
        replay = transport.replay(self.fallback, transport.routes(self.directory, [TAG]))
        with replay(Request(self.url)) as response:
            self.assertEqual(response.read(), body)
        with self.assertRaises(HTTPError) as refused:
            replay(Request(self.url, method='POST'))
        self.assertEqual(refused.exception.code, 405)
        refused.exception.close()
        for different in (self.url.replace(self.digest, 'd' * 64), self.url.replace('per_page=10', 'per_page=1')):
            with self.assertRaises(HTTPError):
                replay(Request(different))
        self.assertEqual(self.fallback.call_count, 2)
        (self.release / transport.CORE_PUBLISHER_RESPONSE).chmod(0o644)
        with self.assertRaisesRegex(ValueError, 'transport binding'):
            replay(Request(self.url))


if __name__ == '__main__':
    unittest.main()
