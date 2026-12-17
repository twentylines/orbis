import importlib.util
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('scan', Path(__file__).with_name('orbis-published-scan.py'))
scan = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scan)


class PublishedScanTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.work = Path(work.name)
        self.release = dict(schema='orbis.release.v1', image=scan.IMAGE, tag='v0.9.14-beta.1',
                            commit='a' * 40, digest='sha256:' + 'b' * 64)
        self.receipt = dict(schema='orbis.image-security.v1', imageDigest=self.release['digest'], platforms=[
            dict(architecture=arch, knownHighOrCritical=0, actionableHighOrCritical=0,
                 advisoryIds=[], notApplicableAdvisoryIds=[]) for arch in ('amd64', 'arm64')])
        self.summary = self.work / 'summary'
        self.enterContext(patch.dict(os.environ, GITHUB_STEP_SUMMARY=str(self.summary)))
        self.output = self.enterContext(redirect_stdout(io.StringIO()))

    def resolve(self, release, checksum=None):
        pin = {key: self.release[key] for key in ('tag', 'commit')}
        raw = json.dumps(release).encode()
        selection = ('nightly', pin, False, b'launcher', pin)
        manifest = dict(releaseManifestSha256=checksum or scan.BOOT.sha(raw))
        with patch.object(scan.BOOT, 'fetch', return_value=b'{}'), \
             patch.object(scan.BOOT, 'select_verified_channel_launcher', return_value=selection), \
             patch.object(scan.BOOT, 'fetch_release_manifest', return_value=raw), \
             patch.object(scan.BOOT, 'verify_source_package', return_value=(manifest, {})):
            return scan.resolve('nightly', self.work)

    def test_publisher_proof_is_required_for_signed_channels(self):
        with patch.object(scan.POLICY, 'prepare_proof', side_effect=ValueError('bad proof')) as proof:
            with self.assertRaisesRegex(ValueError, 'bad proof'):
                self.resolve(self.release)
            proof.assert_called_once()

    def test_rejects_substitutions_before_fetching_image(self):
        for changes in (dict(image='other'), dict(digest='latest'), dict(tag='v0.9.13'), dict(commit='c' * 40)):
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, 'release identity'):
                self.resolve(self.release | changes)
        with self.assertRaisesRegex(ValueError, 'pinned installer'):
            self.resolve(self.release, '0' * 64)

    def test_clean_and_actionable_summaries(self):
        self.assertFalse(scan.summarize('stable', self.release, self.receipt))
        self.receipt['platforms'][1].update(knownHighOrCritical=3, actionableHighOrCritical=3,
                                           advisoryIds=['private-detail'])
        self.assertTrue(scan.summarize('nightly', self.release, self.receipt))
        self.assertIn('arm64 | 3 | 3', self.summary.read_text())
        self.assertIn('::error::Nightly', self.output.getvalue())
        self.assertNotIn('private-detail', self.summary.read_text() + self.output.getvalue())

    def test_incomplete_scans_never_pass(self):
        for receipt in (self.receipt | dict(imageDigest='other'),
                        self.receipt | dict(platforms=self.receipt['platforms'][:1]),
                        self.receipt | dict(platforms=self.receipt['platforms'][:1] * 2)):
            with self.assertRaises(ValueError):
                scan.summarize('nightly', self.release, receipt)
        with patch.object(scan, 'resolve', return_value=self.release), patch.object(scan.subprocess, 'run'):
            with self.assertRaisesRegex(RuntimeError, 'did not finish'):
                scan.scan('nightly', self.work)
