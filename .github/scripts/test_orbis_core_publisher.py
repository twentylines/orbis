import copy
import hashlib
import json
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
    def test_active_publication_only_accepts_this_signed_attempt(self):
        repo = publisher.POLICY.REPOSITORY
        path = '.github/workflows/release.yml'
        env = dict(GITHUB_REPOSITORY=repo, GITHUB_SHA=COMMIT, GITHUB_REF='refs/heads/main',
                   GITHUB_WORKFLOW_REF=f'{repo}/{path}@refs/heads/main', RUNNER_ENVIRONMENT='github-hosted',
                   GITHUB_EVENT_NAME='workflow_dispatch', GITHUB_RUN_ID=RUN, GITHUB_RUN_ATTEMPT=ATTEMPT)
        state = dict(id=int(RUN), head_sha=COMMIT, status='in_progress', head_branch='main', path=path,
                     event='workflow_dispatch', run_attempt=int(ATTEMPT), head_repository=dict(full_name=repo))
        job = dict(name='assemble-and-attest', run_id=int(RUN), head_sha=COMMIT, status='completed',
                   conclusion='success', completed_at=NOW.isoformat())
        def fetch(route):
            self.assertIn(f'/{RUN}/attempts/{ATTEMPT}/jobs', route)
            return json.dumps(dict(total_count=1, jobs=[job]))
        def check(environment):
            return publisher.active_publication(fetch, state, COMMIT, int(RUN), environment)
        self.assertEqual(check(env)['updated_at'], NOW.isoformat())
        for key in env:
            with self.subTest(key=key), self.assertRaises(ValueError):
                check({**env, key:'other'})
        job['conclusion'] = 'failure'
        with self.assertRaises(ValueError):
            check(env)

    def setUp(self):
        self.files = {name: {'sha256': 'a' * 64} for name in publisher.POLICY.ASSET_NAMES | {'qualified-release-manifest.json'}}
        workflow = publisher.POLICY.PREFIX + '/.github/workflows/release.yml@refs/heads/main'
        self.certificate = {
            'issuer': publisher.POLICY.ISSUER, 'sourceRepositoryURI': publisher.POLICY.PREFIX, 'sourceRepositoryIdentifier': publisher.POLICY.REPOSITORY_ID,
            'sourceRepositoryOwnerIdentifier': publisher.POLICY.OWNER_ID, 'sourceRepositoryDigest': COMMIT,
            'sourceRepositoryRef': 'refs/heads/main', 'buildConfigURI': workflow, 'buildSignerURI': workflow,
            'buildConfigDigest': COMMIT, 'buildSignerDigest': COMMIT, 'runnerEnvironment': 'github-hosted',
            'buildTrigger': 'workflow_dispatch', 'runInvocationURI': publisher.POLICY.PREFIX + '/actions/runs/1234/attempts/2',
        }
        self.statement = {
            '_type': 'https://in-toto.io/Statement/v1', 'predicateType': publisher.POLICY.PREDICATE,
            'subject': [{'name': name, 'digest': digest} for name, digest in self.files.items()],
        }
        self.result = {'signature': {'certificate': self.certificate}, 'statement': self.statement,
                       'verifiedTimestamps': [{'type': 'Tlog', 'timestamp': NOW.isoformat()}]}

    def verify(self):
        publisher.POLICY.verify_claims([{'verificationResult': self.result}], self.files, COMMIT, RUN, ATTEMPT, now=NOW, maximum_age=1800)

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

    def test_checked_bundle_verification_uses_its_real_temporary_workspace(self):
        result = [{'verificationResult': self.result}]
        with tempfile.TemporaryDirectory() as scratch:
            work = Path(scratch)
            manifest = work / 'qualified-release-manifest.json'
            bundle = work / 'attestation.json'
            with (patch.object(publisher.shutil, 'which', return_value='/opt/tools/gh'),
                  patch.object(publisher.POLICY, 'run_verifier', return_value=json.dumps(result).encode()) as run):
                self.assertEqual(publisher.verified_attestations(manifest, COMMIT, work, bundle=bundle), result)
            command, temporary = run.call_args.args
            environment = run.call_args.kwargs['environment']
            self.assertEqual(Path(temporary).parent, work)
            self.assertEqual(command[command.index('--bundle') + 1], str(bundle))
            self.assertEqual(environment['XDG_CACHE_HOME'], str(Path(temporary) / 'cache'))
            self.assertEqual(environment['GH_CONFIG_DIR'], str(Path(temporary) / 'config'))
            self.assertNotIn('GH_TOKEN', environment)

    def test_promotion_binds_the_downloaded_manifest_to_the_completed_attempt(self):
        manifest = Path('qualified-release-manifest.json')
        publication = {
            'run_started_at': (NOW - timedelta(minutes=15)).isoformat(),
            'updated_at': (NOW + timedelta(minutes=30)).isoformat(),
            'run_attempt': int(ATTEMPT),
        }
        other_attempt = copy.deepcopy(self.result)
        other_attempt['signature']['certificate']['runInvocationURI'] = publisher.POLICY.PREFIX + '/actions/runs/1234/attempts/1'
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

    def test_host_retains_trusted_root_and_proof_for_offline_verification(self):
        names = publisher.POLICY.ASSET_NAMES | {'release-manifest.json'}
        assets = {name: f'bytes for {name}'.encode() for name in names}
        self.statement['subject'] = [
            {'name': name if name != 'release-manifest.json' else 'qualified-release-manifest.json',
             'digest': {'sha256': hashlib.sha256(body).hexdigest()}}
            for name, body in assets.items()
        ]
        proof = json.dumps([{'verificationResult': self.result}]).encode()
        bundle = json.dumps({'attestations': [{'bundle': {'opaque': 'signed fixture'}}]}).encode()
        root = b'{"tlogs":[{}],"certificateAuthorities":[{}]}\n'
        with tempfile.TemporaryDirectory() as scratch:
            work = Path(scratch)
            with patch.object(publisher.POLICY, 'run_verifier', side_effect=[root, proof, proof, proof]) as run:
                with patch.object(publisher.POLICY, 'datetime', wraps=datetime) as clock:
                    clock.now.return_value = NOW
                    clock.fromisoformat.side_effect = datetime.fromisoformat
                    publisher.POLICY.prepare_proof(work, Path('/pinned/gh'), lambda *_: bundle, assets, COMMIT)
                self.assertTrue(all((work / file).stat().st_mode & 0o777 == 0o600
                                    for file in ('release-manifest.json', 'attestations.jsonl', 'trust-root.jsonl')))
                publisher.POLICY.verify_retained(work, Path('/pinned/gh'), assets, COMMIT, now=NOW)
                call = run.call_args.args[0]
                self.assertIn('--custom-trusted-root', call)
                self.assertIn('--bundle', call)
                with self.assertRaisesRegex(ValueError, 'did not attest'):
                    publisher.POLICY.verify_retained(work, Path('/pinned/gh'),
                        {**assets, 'install-orbis.py': b'changed launcher'}, COMMIT, now=NOW)
            empty = lambda *_: b'{"attestations":[]}'
            with patch.object(publisher.POLICY, 'run_verifier') as run:
                with self.assertRaisesRegex(publisher.POLICY.PublisherVerificationError, 'proof could not be downloaded'):
                    publisher.POLICY.prepare_proof(work, Path('/pinned/gh'), empty, assets, COMMIT)
                run.assert_not_called()

    def test_trust_failure_reports_the_stage_without_vendor_details(self):
        assets = {'release-manifest.json': b'published manifest'}
        bundle = b'{"attestations":[{"bundle":{"fixture":true}}]}'
        with tempfile.TemporaryDirectory() as scratch:
            work = Path(scratch)
            env = publisher.POLICY.verifier_environment(work)
            self.assertEqual(env['HOME'], scratch)
            self.assertEqual(env['XDG_CACHE_HOME'], str(work / 'cache'))
            self.assertEqual(env['XDG_STATE_HOME'], str(work / 'state'))
            self.assertNotIn('GH_TOKEN', env)
            self.assertNotIn('GITHUB_TOKEN', env)
            with patch.object(publisher.POLICY, 'run_verifier', side_effect=OSError('vendor fixture detail')):
                with self.assertRaises(publisher.POLICY.PublisherVerificationError) as refusal:
                    publisher.POLICY.prepare_proof(work, Path('/pinned/gh'), lambda *_: bundle, assets, COMMIT)
            self.assertEqual(str(refusal.exception), 'The public signing trust could not be verified.')
            self.assertEqual(list(work.iterdir()), [])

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
