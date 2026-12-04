import copy
from datetime import datetime, timedelta, timezone
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('publisher', Path(__file__).with_name('orbis-core-publisher.py'))
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)
COMMIT = 'f' * 40
RUN, ATTEMPT = '1234', '2'
NOW = datetime(2026, 12, 4, tzinfo=timezone.utc)


class PublisherPolicyTests(unittest.TestCase):
    def setUp(self):
        self.files = {name: {'sha256': 'a' * 64} for name in publisher.ASSET_NAMES | {'qualified-release-manifest.json'}}
        workflow = publisher.PREFIX + '/.github/workflows/release.yml@refs/heads/main'
        self.certificate = {
            'issuer': publisher.ISSUER, 'sourceRepositoryURI': publisher.PREFIX, 'sourceRepositoryIdentifier': publisher.REPOSITORY_ID,
            'sourceRepositoryOwnerIdentifier': publisher.OWNER_ID, 'sourceRepositoryDigest': COMMIT,
            'sourceRepositoryRef': 'refs/heads/main', 'buildConfigURI': workflow, 'buildSignerURI': workflow,
            'buildConfigDigest': COMMIT, 'buildSignerDigest': COMMIT, 'runnerEnvironment': 'github-hosted',
            'buildTrigger': 'workflow_dispatch', 'runInvocationURI': publisher.PREFIX + '/actions/runs/1234/attempts/2',
        }
        self.statement = {
            '_type': 'https://in-toto.io/Statement/v1', 'predicateType': publisher.PREDICATE,
            'subject': [{'name': name, 'digest': digest} for name, digest in self.files.items()],
        }
        self.result = {'signature': {'certificate': self.certificate}, 'statement': self.statement,
                       'verifiedTimestamps': [{'type': 'Tlog', 'timestamp': NOW.isoformat()}]}

    def verify(self):
        publisher.verify_claims([{'verificationResult': self.result}], self.files, COMMIT, RUN, ATTEMPT, now=NOW, maximum_age=1800)

    def test_verified_publisher_and_exact_subject_set(self):
        self.verify()
        for name in ('sourceRepositoryIdentifier', 'buildConfigDigest', 'buildSignerURI', 'sourceRepositoryRef', 'runInvocationURI'):
            with self.subTest(name=name):
                previous = self.certificate[name]
                self.certificate[name] = 'different'
                with self.assertRaises(ValueError):
                    self.verify()
                self.certificate[name] = previous

    def test_changes_to_signed_assets_and_timestamp_refuse_before_release(self):
        original = copy.deepcopy(self.statement['subject'])
        self.statement['subject'][0]['digest'] = {'sha256': 'b' * 64}
        with self.assertRaises(ValueError):
            self.verify()
        self.statement['subject'] = original[:-1] + [original[0]]
        with self.assertRaises(ValueError):
            self.verify()
        self.statement['subject'] = original
        self.result['verifiedTimestamps'][0]['timestamp'] = (NOW - timedelta(minutes=31)).isoformat()
        with self.assertRaises(ValueError):
            self.verify()
        self.result['verifiedTimestamps'][0]['timestamp'] = (NOW + timedelta(minutes=3)).isoformat()
        with self.assertRaises(ValueError):
            self.verify()

    def test_promotion_binds_the_downloaded_manifest_to_the_completed_attempt(self):
        manifest = Path('qualified-release-manifest.json')
        publication = {
            'run_started_at': (NOW - timedelta(minutes=15)).isoformat(),
            'updated_at': (NOW + timedelta(minutes=30)).isoformat(),
            'run_attempt': int(ATTEMPT),
        }
        other_attempt = copy.deepcopy(self.result)
        other_attempt['signature']['certificate']['runInvocationURI'] = publisher.PREFIX + '/actions/runs/1234/attempts/1'
        with patch.object(publisher, 'verified_attestations',
                          return_value=[{'verificationResult': other_attempt}, {'verificationResult': self.result}]) as verify:
            publisher.verify_published(manifest, self.files, COMMIT, RUN, publication)
            verify.assert_called_once_with(manifest, COMMIT, manifest.parent)
        with patch.object(publisher, 'verified_attestations', return_value=[{'verificationResult': other_attempt}]):
            with self.assertRaisesRegex(ValueError, 'No valid attestation'):
                publisher.verify_published(manifest, self.files, COMMIT, RUN, publication)
        for wrong_time in (NOW - timedelta(hours=1), NOW + timedelta(hours=1)):
            self.result['verifiedTimestamps'][0]['timestamp'] = wrong_time.isoformat()
            with patch.object(publisher, 'verified_attestations', return_value=[{'verificationResult': self.result}]):
                with self.assertRaisesRegex(ValueError, 'No valid attestation'):
                    publisher.verify_published(manifest, self.files, COMMIT, RUN, publication)

    def test_exact_files_are_hashed_and_symbolic_or_hard_links_refuse(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            for name in self.files:
                (path / name).write_bytes(b'verified artifact fixture')
            self.assertEqual(publisher.subjects(path).keys(), self.files.keys())
            link = path / 'install-orbis.py'
            manifest = path / 'qualified-release-manifest.json'
            link.unlink()
            link.symlink_to(manifest)
            with self.assertRaises((OSError, ValueError)):
                publisher.subjects(path)
            link.unlink()
            os.link(manifest, link)
            with self.assertRaises(ValueError):
                publisher.subjects(path)


if __name__ == '__main__':
    unittest.main()
