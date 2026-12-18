import copy
from contextlib import redirect_stdout
import importlib.util
import io
import json
import os
import subprocess
from pathlib import Path
import tempfile
import textwrap
import unittest
from urllib.error import HTTPError
from unittest import mock


SPEC = importlib.util.spec_from_file_location("installer_site", Path(__file__).with_name("publish-installer-site.py"))
SITE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SITE)


class InstallerEndpointTests(unittest.TestCase):
    def test_literal_required_updates_are_included_without_executing_published_source(self):
        values = {'scripts/orbis-installer-bundle.py': b"SCHEMA = 'orbis.installer-bundle.v1'\nINSTALLER_SCHEMA = 'orbis.installer-bundle.v2'\nREQUIRED = {'scripts/install-orbis.py'}\nREQUIRED |= {'scripts/orbis-host-volume-engine.py'}\nraise Exception('must not execute')\n"}
        self.assertEqual(SITE.required_sources(values), {'scripts/install-orbis.py', 'scripts/orbis-host-volume-engine.py'})
        for body in [b"REQUIRED = {'one'}\nREQUIRED |= callback()", b"REQUIRED = {'one'}\nREQUIRED += {'two'}"]:
            with self.assertRaises(ValueError): SITE.required_sources({'scripts/orbis-installer-bundle.py': body})

    def test_installer_publication_requires_a_public_release_receipt(self):
        workflow = (Path(__file__).resolve().parent.parent / '.github/workflows/installer-site.yml').read_text()
        triggers = workflow.split('\npermissions:', 1)[0]
        self.assertNotIn('  push:', triggers)
        self.assertIn("workflows: ['Orbis release', 'Qualify Orbis OTA rollout']", triggers)
        self.assertIn('public_release_run:', triggers)
        start = workflow.index('          [[ "$UPSTREAM_RUN"')
        end = workflow.index('\n      - name: Require the completed OTA rollout', start)
        admission = textwrap.dedent(workflow[start:end])
        # Run the production filter against synthetic API responses. This
        # invokes jq with the workflow's actual expressions and never calls GitHub.
        gh = '''
gh() {
  [[ "$#" == 4 && "$1" == api && "$3" == --jq ]]
  case "$2" in
    "repos/$GITHUB_REPOSITORY/actions/runs/123") jq -r "$4" <<< "$FIXTURE_RUN" ;;
    "repos/$GITHUB_REPOSITORY/actions/runs/123/jobs") jq -r "$4" <<< "$FIXTURE_JOBS" ;;
    *) return 2 ;;
  esac
}
'''
        repo = 'twentylines/orbis'
        public = {'path': '.github/workflows/release.yml', 'conclusion': 'success', 'head_repository': {'full_name': repo}}
        step = {'name': 'Verify the GitHub release is public', 'conclusion': 'success'}
        publish = {'name': 'publish', 'conclusion': 'success', 'steps': [step]}
        cases = [
            ('published', '123', public, [publish], 'true'),
            ('draft', '123', public, [{**publish, 'steps': [{**step, 'conclusion': 'skipped'}]}], 'false'),
            ('missing-public-check', '123', public, [{**publish, 'steps': []}], 'false'),
            ('duplicate-publish', '123', public, [publish, publish], 'false'),
            ('failed-publish', '123', public, [{**publish, 'conclusion': 'failure'}], 'false'),
            ('failed-release', '123', {**public, 'conclusion': 'failure'}, [publish], None),
            ('wrong-workflow', '123', {**public, 'path': '.github/workflows/ci.yml'}, [publish], None),
            ('wrong-repository', '123', {**public, 'head_repository': {'full_name': 'example/orbis'}}, [publish], None),
            ('invalid-run', 'other', public, [publish], None),
        ]
        for name, run_id, run, jobs, expected in cases:
            with self.subTest(name=name):
                output = Path(self.temp.name) / name
                result = subprocess.run(['/bin/bash', '--noprofile', '--norc', '-euo', 'pipefail', '-c', gh + admission],
                    env={**os.environ, 'GITHUB_OUTPUT': str(output), 'GITHUB_REPOSITORY': repo, 'UPSTREAM_RUN': run_id,
                         'FIXTURE_RUN': json.dumps(run), 'FIXTURE_JOBS': json.dumps({'jobs': jobs})},
                    capture_output=True, check=False, text=True)
                if expected is None:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertFalse(output.exists())
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(output.read_text(), f'publish={expected}\n')

    def test_installer_publication_waits_for_full_checks_of_the_same_source(self):
        workflow = (Path(__file__).resolve().parent.parent / '.github/workflows/installer-site.yml').read_text()
        self.assertIn('uses: ./.github/workflows/ci.yml', workflow)
        self.assertIn('uses: ./.github/workflows/integration-tests.yml', workflow)
        self.assertIn('needs: [release-admission, verify, integration]', workflow)
        self.assertEqual(workflow.count("if: needs.release-admission.outputs.publish == 'true'"), 3)
        self.assertIn('uses: ./.github/workflows/installer-deploy.yml', workflow)
        workflow = (Path(__file__).resolve().parent.parent / '.github/workflows/installer-deploy.yml').read_text()
        self.assertIn('--verify-served', workflow)
        self.assertIn('ref: ${{ github.sha }}', workflow)
        self.assertNotIn('ref: main', workflow)
        self.assertLess(workflow.index('git/ref/heads/main'), workflow.index('scripts/publish-installer-site.py "$INSTALLER_WORK/'))

    def test_coordinated_installer_requires_a_successful_final_rollout_on_main(self):
        workflow = (Path(__file__).resolve().parent.parent / '.github/workflows/installer-site.yml').read_text()
        step = workflow.split('      - name: Require the completed OTA rollout\n', 1)[1].split('\n      - name:', 1)[0]
        admission = textwrap.dedent(step.split('        run: |\n', 1)[1])
        gh = '''
gh() {
  case "$*" in
    "api repos/$GITHUB_REPOSITORY/actions/runs/123") printf '%s\n' "$FIXTURE_RUN" ;;
    "api repos/$GITHUB_REPOSITORY/actions/runs/123/artifacts?per_page=100") printf '%s\n' "$FIXTURE_ARTIFACTS" ;;
    "api repos/$GITHUB_REPOSITORY/compare/$ROLLOUT_HEAD...$GITHUB_SHA?per_page=1") printf '%s\n' "$FIXTURE_COMPARISON" ;;
    "run download 123 --repo $GITHUB_REPOSITORY --name orbis-installer-rollout-123-2 --dir "*)
      printf '%s\n' "$FIXTURE_APPROVAL" > "${!#}/approval.json" ;;
    *) return 2 ;;
  esac
}
'''
        repo = 'twentylines/orbis'
        head = 'a' * 40
        previous_head = 'c' * 40
        run = {'path': '.github/workflows/ota-rollout.yml', 'event': 'workflow_dispatch', 'status': 'completed',
               'conclusion': 'success', 'head_repository': {'full_name': repo}, 'head_branch': 'main', 'head_sha': head, 'run_attempt': 2}
        ahead = {'status': 'ahead', 'ahead_by': 2, 'behind_by': 0, 'base_commit': {'sha': previous_head},
                 'merge_base_commit': {'sha': previous_head}}
        artifact = {'name': 'orbis-installer-rollout-123-2', 'expired': False, 'size_in_bytes': 400}
        approval = {'schema': 'orbis.installer-qualified-approval.v1', 'tag': 'v0.9.2-beta.17', 'commit': head, 'digest': 'sha256:' + 'b' * 64}
        cases = [
            ('exact', run, [artifact], approval, 'workflow_dispatch', {}, True),
            ('golden-candidate', run, [artifact], {**approval, 'tag': 'v0.9.14-rc.1'}, 'workflow_dispatch', {}, True),
            ('invalid-candidate', run, [artifact], {**approval, 'tag': 'v0.9.14-GC'}, 'workflow_dispatch', {}, None),
            ('descendant', {**run, 'head_sha': previous_head}, [artifact], approval, 'workflow_dispatch', ahead, True),
            ('diverged', {**run, 'head_sha': previous_head}, [artifact], approval, 'workflow_dispatch',
             {**ahead, 'status': 'diverged', 'behind_by': 1}, None),
            ('unrelated-merge-base', {**run, 'head_sha': previous_head}, [artifact], approval, 'workflow_dispatch',
             {**ahead, 'merge_base_commit': {'sha': 'd' * 40}}, None),
            ('public-smoke-test', {**run, 'path': '.github/workflows/draft-upgrade-runtime.yml'}, [artifact], approval,
             'workflow_dispatch', {}, None),
            ('failed-rollout', {**run, 'conclusion': 'failure'}, [artifact], approval, 'workflow_dispatch', {}, None),
            ('first-phase-event', run, [], approval, 'workflow_run', {}, False),
            ('first-phase-manual', run, [], approval, 'workflow_dispatch', {}, None),
            ('old-attempt', run, [{**artifact, 'name': 'orbis-installer-rollout-123-1'}], approval, 'workflow_dispatch', {}, None),
            ('duplicate', run, [artifact, artifact], approval, 'workflow_dispatch', {}, None),
            ('invalid-digest', run, [artifact], {**approval, 'digest': 'invalid'}, 'workflow_dispatch', {}, None),
        ]
        for name, metadata, artifacts, receipt, event, comparison, publish in cases:
            with self.subTest(name=name):
                output = Path(self.temp.name) / name
                result = subprocess.run(['/bin/bash', '--noprofile', '--norc', '-euo', 'pipefail', '-c', gh + admission],
                    env={**os.environ, 'GITHUB_OUTPUT': str(output), 'GITHUB_REPOSITORY': repo, 'GITHUB_SHA': head, 'UPSTREAM_RUN': '123',
                         'GITHUB_WORKSPACE': self.temp.name, 'GITHUB_EVENT_NAME': event, 'FIXTURE_RUN': json.dumps(metadata),
                         'ROLLOUT_HEAD': metadata['head_sha'], 'FIXTURE_COMPARISON': json.dumps(comparison),
                         'FIXTURE_ARTIFACTS': json.dumps({'artifacts': artifacts}), 'FIXTURE_APPROVAL': json.dumps(receipt)},
                    capture_output=True, check=False, text=True)
                self.assertEqual(result.returncode == 0, publish is not None, result.stderr)
                if publish:
                    identity, status = output.read_text().splitlines()
                    self.assertEqual(json.loads(identity.removeprefix('approval=')), receipt)
                    self.assertEqual(status, 'publish=true')
                elif publish is False:
                    self.assertEqual(output.read_text(), 'publish=false\n')
                else:
                    self.assertFalse(output.exists())

    def setUp(self):
        self.release = {"schema": "orbis.release.v1", "image": "ghcr.io/twentylines/orbis", "tag": "v1.0.0", "commit": "a" * 40, "digest": "sha256:" + "b" * 64, "installationProtocol": "orbis.installation-state.v1", "runtipiCompatibility": "4.10.1"}
        self.files = {name: b"# public source\n" for name in SITE.BUILD.REQUIRED}
        self.files["scripts/install-orbis.py"] = Path(__file__).with_name("install-orbis.py").read_bytes()
        self.files["scripts/orbis-installer-bundle.py"] = ("SCHEMA = " + repr(SITE.BUILD.SCHEMA) + "\nINSTALLER_SCHEMA = " + repr(SITE.BUILD.INSTALLER_SCHEMA) + "\nREQUIRED = " + repr(SITE.BUILD.REQUIRED) + "\nBUILD_ONLY = " + repr(SITE.BUILD.BUILD_ONLY)).encode()
        self.assets = {**SITE.BUILD.build(self.files, json.dumps(self.release).encode()), "release-manifest.json": json.dumps(self.release).encode()}
        self.selected = self.record(self.release["tag"])
        self.selected["assets"] = [{"name": name, "browser_download_url": SITE.BASE + "download/" + self.selected["tag_name"] + "/" + name, "state": "uploaded", "size": len(data), "digest": "sha256:" + SITE.BUILD.sha(data)} for name, data in self.assets.items()]
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.output = Path(self.temp.name) / "site"

    def record(self, tag, *, draft=False):
        return {"name": "Orbis release " + tag.removeprefix("v"), "tag_name": tag, "draft": draft, "published_at": "2026-10-23T00:00:00Z", "html_url": SITE.BASE + "tag/" + tag, "assets": []}

    def publish(self, releases=None, assets=None, commit=None, *, channel="stable"):
        assets = self.assets if assets is None else assets
        def fetch(url, limit):
            content = assets[url.rsplit("/", 1)[1]]
            self.assertLessEqual(len(content), limit)
            return content
        with mock.patch.object(SITE, "tag_commit", return_value=commit or self.release["commit"]), mock.patch.object(SITE.BUILD, "committed_files", return_value=self.files):
            return SITE.site(Path(self.temp.name), releases or [self.selected], self.output, fetch, channel=channel)

    def test_default_stable_selects_final_and_nightly_orders_prereleases_semantically(self):
        rows = [self.record(tag) for tag in ["v0.1.0-beta.9", "v0.1.0-beta.68", "v0.1.0-beta.10"]]
        rows += [self.record("v9.0.0", draft=True)]
        rows += [self.record("v0.1.0")]
        rows += [self.record("v0.2.0-beta.1")]
        self.assertEqual(SITE.newest(rows)["tag_name"], "v0.1.0")
        self.assertEqual(SITE.newest(rows, "nightly")["tag_name"], "v0.2.0-beta.1")
        betas = [self.record(tag) for tag in ["v0.1.0-beta.9", "v0.1.0-beta.68", "v0.1.0-beta.10"]]
        self.assertEqual(SITE.newest(betas, "nightly")["tag_name"], "v0.1.0-beta.68")

    def test_no_stable_release_does_not_fall_back_to_beta_and_malformed_tags_are_excluded(self):
        rows = [self.record(tag) for tag in ["v1.0.1-beta.1", "v1.0.0-nightly.20261027", "v01.0.0", "v1.0.0-beta.01"]]
        with self.assertRaisesRegex(ValueError, "No published Stable"):
            SITE.newest(rows)
        self.assertEqual(SITE.newest(rows, "nightly")["tag_name"], "v1.0.1-beta.1")

    def run_cli(self, releases, *options):
        source = Path(self.temp.name) / "releases.json"
        source.write_text(json.dumps(releases))
        log = io.StringIO()
        with redirect_stdout(log):
            SITE.main([str(source), str(self.output), *options])
        return json.loads(log.getvalue())

    def test_optional_missing_stable_preserves_existing_endpoint_without_fetching_beta(self):
        self.output.mkdir()
        launcher = self.output / "install"
        launcher.write_bytes(b"previous verified launcher")
        outputs = Path(self.temp.name) / "workflow-output"
        with mock.patch.object(SITE.BOOT, "fetch", side_effect=AssertionError("must not fetch a beta")):
            result = self.run_cli([self.record("v1.0.0-beta.1")], "--if-available", "--github-output", str(outputs))
        self.assertEqual(result["available"], False)
        self.assertEqual(outputs.read_text(), "available=false\nrollout=pending\n")
        self.assertEqual(launcher.read_bytes(), b"previous verified launcher")
        self.assertEqual({p.name for p in self.output.iterdir()}, {"install"})

    def test_missing_channel_still_fails_without_explicit_optional_flag(self):
        with self.assertRaises(SITE.NoPublishedRelease):
            self.run_cli([self.record("v1.0.0-beta.1")])
        self.assertFalse(self.output.exists())

    def test_optional_missing_channel_never_hides_invalid_data_or_unverified_assets(self):
        outputs = Path(self.temp.name) / "workflow-output"
        for rows in [{}, [self.record("v1.0.0")]]:
            with self.subTest(rows=type(rows).__name__), self.assertRaises(ValueError):
                self.run_cli(rows, "--if-available", "--github-output", str(outputs))
            self.assertFalse(outputs.exists())
            self.assertFalse(self.output.exists())

    def test_workflow_availability_is_true_only_after_verification_finishes(self):
        outputs = Path(self.temp.name) / "workflow-output"
        with mock.patch.object(SITE, "site", return_value={"channel": "stable", "tag": "v1.0.0"}) as publish:
            result = self.run_cli([self.selected], "--if-available", "--github-output", str(outputs))
        publish.assert_called_once()
        self.assertTrue(result["available"])
        self.assertEqual(outputs.read_text(), "available=true\nrollout=ready\n")

    def test_serves_exact_release_launcher_and_only_explicit_public_outputs(self):
        (Path(self.temp.name) / "HANDOFF.md").write_text("private notes")
        (Path(self.temp.name) / ".env").write_text("private environment")
        result = self.publish()
        self.assertEqual(result["tag"], self.release["tag"])
        self.assertEqual(result["channel"], "stable")
        self.assertEqual((self.output / "install").read_bytes(), self.assets["install-orbis.py"])
        channel = json.loads((self.output / "latest.json").read_text())
        self.assertEqual(channel["channel"], "stable")
        self.assertEqual(channel["commit"], self.release["commit"])
        self.assertEqual(channel["launcherSha256"], SITE.BUILD.sha((self.output / "install").read_bytes()))
        self.assertEqual({p.name for p in self.output.iterdir()}, {"install", "latest.json", "index.html", ".nojekyll"})

    def test_offline_bundle_is_not_downloaded_or_served_as_the_cli_installer(self):
        release = copy.deepcopy(self.selected)
        release["assets"].insert(0, {"name": "orbis-amd64.orbis", "state": "uploaded"})
        self.publish([release], self.assets)
        self.assertEqual((self.output / "install").read_bytes(), self.assets["install-orbis.py"])

    def test_qualified_manifest_uses_the_original_source_bound_installer_bytes(self):
        release = {**self.release, 'runtipiCompatibility': '4.12.0'}
        release_body = json.dumps(release).encode()
        name = SITE.POLICY.QUALIFIED_CORE_MANIFEST
        assets = {**SITE.BUILD.build(self.files, release_body), name: release_body}
        selected = copy.deepcopy(self.selected)
        selected['assets'] = [
            {'name': asset, 'browser_download_url': SITE.BASE + 'download/' + release['tag'] + '/' + asset,
             'state': 'uploaded', 'size': len(body), 'digest': 'sha256:' + SITE.BUILD.sha(body)}
            for asset, body in assets.items()
        ]
        self.publish([selected], assets)
        self.assertEqual((self.output / 'install').read_bytes(), assets['install-orbis.py'])

        legacy = dict(next(asset for asset in selected['assets'] if asset['name'] == name))
        legacy['name'] = SITE.POLICY.CORE_MANIFEST
        legacy['browser_download_url'] = legacy['browser_download_url'].replace(name, legacy['name'])
        selected['assets'].append(legacy)
        with self.assertRaisesRegex(ValueError, 'missing a unique release-manifest.json'):
            self.publish([selected], {**assets, legacy['name']: release_body})

    def test_older_source_bound_packages_use_their_original_required_file_list(self):
        required = SITE.BUILD.REQUIRED - {"scripts/orbis-install-ui.py"}
        del self.files["scripts/orbis-install-ui.py"]
        self.files["scripts/orbis-installer-bundle.py"] = ("SCHEMA = " + repr(SITE.BUILD.SCHEMA) + "\nINSTALLER_SCHEMA = " + repr(SITE.BUILD.INSTALLER_SCHEMA) + "\nREQUIRED = " + repr(required)).encode()
        with mock.patch.object(SITE.BUILD, "REQUIRED", required), mock.patch.object(SITE.BUILD, 'BUILD_ONLY', set()):
            assets = {**SITE.BUILD.build(self.files, self.assets["release-manifest.json"]), "release-manifest.json": self.assets["release-manifest.json"]}
        selected = copy.deepcopy(self.selected)
        for item in selected["assets"]:
            data = assets[item["name"]]; item.update(size=len(data), digest="sha256:" + SITE.BUILD.sha(data))
        self.publish([selected], assets)
        self.assertEqual((self.output / "install").read_bytes(), assets["install-orbis.py"])

    def test_incomplete_newest_release_never_falls_back_to_an_older_installer(self):
        newer = self.record("v1.0.1-beta.69")
        with self.assertRaisesRegex(ValueError, "missing a unique"):
            self.publish([self.selected, newer], channel="nightly")
        self.assertFalse(self.output.exists())

    def test_corrupt_asset_or_digest_is_rejected_before_public_output(self):
        for field, value in [("digest", "sha256:" + "0" * 64), ("size", True), ("state", "new"), ("browser_download_url", "https://example.test/install.py")]:
            selected = copy.deepcopy(self.selected); selected["assets"][0][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.publish([selected])
            self.assertFalse(self.output.exists())

    def test_tampering_with_a_published_asset_still_fails_even_if_api_digest_matches(self):
        assets = {**self.assets, "install-orbis.py": self.assets["install-orbis.py"] + b"\nraise RuntimeError('altered')\n"}
        selected = copy.deepcopy(self.selected)
        item = next(item for item in selected["assets"] if item["name"] == "install-orbis.py")
        item.update(size=len(assets["install-orbis.py"]), digest="sha256:" + SITE.BUILD.sha(assets["install-orbis.py"]))
        with self.assertRaisesRegex(ValueError, "committed source"):
            self.publish([selected], assets)
        self.assertFalse(self.output.exists())

    def test_archive_contents_are_checked_against_git_even_if_all_download_hashes_match(self):
        changed = {**self.files, "scripts/orbis-install-ui.py": b"# altered runtime source\n"}
        assets = {**SITE.BUILD.build(changed, self.assets["release-manifest.json"]), "release-manifest.json": self.assets["release-manifest.json"]}
        selected = copy.deepcopy(self.selected)
        for item in selected["assets"]:
            data = assets[item["name"]]; item.update(size=len(data), digest="sha256:" + SITE.BUILD.sha(data))
        with self.assertRaisesRegex(ValueError, "committed source"):
            self.publish([selected], assets)
        self.assertFalse(self.output.exists())

    def test_compression_metadata_differences_do_not_change_verified_source_identity(self):
        archive = bytearray(self.assets[SITE.BUILD.ARCHIVE]); archive[4:8] = b"\x01\x00\x00\x00"
        manifest = json.loads(self.assets[SITE.BUILD.MANIFEST])
        manifest["archiveSha256"] = SITE.BUILD.sha(archive)
        manifest_bytes = json.dumps(manifest).encode()
        identity = {"tag": self.release["tag"], "commit": self.release["commit"], "manifestSha256": SITE.BUILD.sha(manifest_bytes)}
        assets = {**self.assets, SITE.BUILD.ARCHIVE: bytes(archive), SITE.BUILD.MANIFEST: manifest_bytes, SITE.BUILD.LAUNCHER: SITE.BUILD.release_launcher(self.files["scripts/install-orbis.py"], identity)}
        selected = copy.deepcopy(self.selected)
        for item in selected["assets"]:
            data = assets[item["name"]]; item.update(size=len(data), digest="sha256:" + SITE.BUILD.sha(data))
        self.publish([selected], assets)
        self.assertEqual((self.output / "install").read_bytes(), assets[SITE.BUILD.LAUNCHER])

    def test_tag_source_mismatch_and_foreign_repository_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "published Git tag"):
            self.publish(commit="f" * 40)
        selected = {**self.selected, "html_url": "https://github.com/other/orbis/releases/tag/v1.0.0"}
        with self.assertRaisesRegex(ValueError, "different repository"):
            self.publish([selected])
        self.assertFalse(self.output.exists())

    def test_duplicate_assets_and_missing_or_malformed_release_lists_fail(self):
        selected = copy.deepcopy(self.selected); selected["assets"].append(selected["assets"][0])
        with self.assertRaisesRegex(ValueError, "unique"):
            self.publish([selected])
        for value in [None, {}, [], [self.record("v1.0.0", draft=True)], [self.record("v0.1.0-beta.1")] * 101]:
            with self.subTest(value=type(value)), self.assertRaises(ValueError):
                SITE.newest(value)



class CombinedChannelEndpointTests(unittest.TestCase):
    setUp = InstallerEndpointTests.setUp
    record = InstallerEndpointTests.record
    def combined(self, rows=None, assets=None, **options):
        assets = self.assets if assets is None else assets
        def fetch(url, limit):
            content = assets[url.rsplit("/", 1)[1]]
            self.assertLessEqual(len(content), limit)
            return content
        with mock.patch.object(SITE, "head_commit", return_value="b" * 40), mock.patch.object(SITE, "tag_commit", return_value=self.release["commit"]), mock.patch.object(SITE.BUILD, "committed_files", return_value=self.files):
            return SITE.channel_site(Path(self.temp.name), rows or [self.selected], self.output, fetch, **options)

    def coordinated_candidate(self, manifest=SITE.POLICY.QUALIFIED_CORE_MANIFEST):
        self.release.update(tag="v1.0.1-beta.2", runtipiCompatibility=SITE.POLICY.QUALIFIED_CORE_BASE)
        body = json.dumps(self.release).encode()
        self.assets = {**SITE.BUILD.build(self.files, body), manifest: body}
        self.selected = self.record(self.release["tag"])
        self.selected["assets"] = [
            {"name": name, "browser_download_url": SITE.BASE + "download/" + self.release["tag"] + "/" + name,
             "state": "uploaded", "size": len(data), "digest": "sha256:" + SITE.BUILD.sha(data)}
            for name, data in self.assets.items()
        ]
        return SITE.approved_installation({"schema": "orbis.installer-qualified-approval.v1",
            **{key: self.release[key] for key in ("tag", "commit", "digest")}})

    def test_public_coordinated_target_remains_off_pages_until_approved(self):
        approval = self.coordinated_candidate()
        for value in (None, {**approval, "tag": "v1.0.1-beta.1"}, {**approval, "digest": "sha256:" + "0" * 64}):
            with self.subTest(approval=value), self.assertRaisesRegex(SITE.NoPublishedRelease, "awaits verified rollout"):
                self.combined(approval=value)
            self.assertFalse(self.output.exists())
        result = self.combined(approval=approval)
        self.assertEqual(result["channels"]["nightly"]["tag"], self.release["tag"])
        self.assertIsNone(result["channels"]["stable"])

    def test_previously_deployed_coordinated_channels_are_bound_to_the_launcher_bytes(self):
        self.coordinated_candidate()
        record = {"tag": self.release["tag"], "commit": self.release["commit"], "launcherSha256": "0" * 64}
        channels = {"schema": "orbis.installer-channels.v1", "channels": {"stable": None, "nightly": record}}
        def previous(url, _):
            if url.endswith("/channels.json"):
                return json.dumps(channels).encode()
            self.assertTrue(url.endswith("/" + SITE.HISTORY))
            return b'{"schema":"orbis.installer-history.v1","installers":{}}'
        with self.assertRaisesRegex(SITE.NoPublishedRelease, "awaits verified rollout"):
            self.combined(previous_fetch=previous)
        self.assertFalse(self.output.exists())
        record["launcherSha256"] = SITE.BUILD.sha(self.assets["install-orbis.py"])
        self.assertEqual(self.combined(previous_fetch=previous)["channels"]["nightly"], record)

    def test_old_coordinated_manifest_cannot_be_placed_on_pages(self):
        approval = self.coordinated_candidate(SITE.POLICY.CORE_MANIFEST)
        with self.assertRaisesRegex(SITE.NoPublishedRelease, "awaits verified rollout"):
            self.combined(approval=approval)
        self.assertFalse(self.output.exists())

    run_cli = InstallerEndpointTests.run_cli

    def legacy_candidate(self, tag="v0.1.0-beta.125", source=b"EXPECTED_RELEASE = None\n"):
        self.release["tag"] = tag
        self.files["scripts/install-orbis.py"] = source
        self.assets = {**SITE.BUILD.build(self.files, json.dumps(self.release).encode()), "release-manifest.json": json.dumps(self.release).encode()}
        self.selected = self.record(tag)
        self.selected["assets"] = [{"name": name, "browser_download_url": SITE.BASE + "download/" + tag + "/" + name, "state": "uploaded", "size": len(data), "digest": "sha256:" + SITE.BUILD.sha(data)} for name, data in self.assets.items()]

    def cli_with_verified_fixture(self, *options):
        actual = SITE.channel_site
        def fetch(url, limit):
            value = self.assets[url.rsplit("/", 1)[1]]
            self.assertLessEqual(len(value), limit)
            return value
        with mock.patch.object(SITE, "head_commit", return_value="b" * 40), mock.patch.object(SITE, "tag_commit", return_value=self.release["commit"]), mock.patch.object(SITE.BUILD, "committed_files", return_value=self.files), mock.patch.object(SITE, "channel_site", side_effect=lambda repository, releases, output: actual(repository, releases, output, fetch)):
            return self.run_cli([self.selected], "--channels", *options)

    def test_only_exact_verified_legacy_launcher_can_skip_deployment_with_optional_flag(self):
        self.legacy_candidate()
        source = self.files["scripts/install-orbis.py"]
        self.output.mkdir(); (self.output / "install").write_bytes(b"previous verified endpoint")
        (self.output / "latest.json").write_bytes(b"previous verified metadata")
        before = {p.name: p.read_bytes() for p in self.output.iterdir()}
        outputs = Path(self.temp.name) / "workflow-output"
        with mock.patch.object(SITE, "LEGACY_CHANNEL_BOOTSTRAPS", {self.release["tag"]: SITE.BUILD.sha(source)}):
            value = self.cli_with_verified_fixture("--if-available", "--github-output", str(outputs))
        self.assertFalse(value["available"])
        self.assertIn("predates channel-aware", value["reason"])
        self.assertEqual(outputs.read_text(), "available=false\nrollout=pending\n")
        self.assertEqual({p.name: p.read_bytes() for p in self.output.iterdir()}, before)

    def test_legacy_launcher_remains_an_error_without_explicit_optional_flag(self):
        self.legacy_candidate()
        with mock.patch.object(SITE, "LEGACY_CHANNEL_BOOTSTRAPS", {self.release["tag"]: SITE.BUILD.sha(self.files["scripts/install-orbis.py"])}), self.assertRaises(SITE.NoPublishedRelease):
            self.cli_with_verified_fixture()
        self.assertFalse(self.output.exists())

    def test_optional_flag_never_hides_a_new_or_changed_or_malformed_channel_candidate(self):
        legacy_hash = SITE.BUILD.sha(b"EXPECTED_RELEASE = None\n")
        cases = [("v0.1.0-beta.126", b"EXPECTED_RELEASE = None\n"), ("v0.1.0-beta.125", b"EXPECTED_RELEASE = None\n# changed\n"), ("v0.1.0-beta.125", b"EXPECTED_RELEASE = None\nCHANNEL_CATALOG = None\nCHANNEL_CATALOG = None\n")]
        for tag, source in cases:
            self.legacy_candidate(tag, source)
            with self.subTest(tag=tag, source=source), mock.patch.object(SITE, "LEGACY_CHANNEL_BOOTSTRAPS", {"v0.1.0-beta.125": legacy_hash}), self.assertRaises(ValueError) as failure:
                self.cli_with_verified_fixture("--if-available")
            self.assertNotIsInstance(failure.exception, SITE.NoPublishedRelease)
            self.assertFalse(self.output.exists())

    def test_served_endpoint_requires_exact_launcher_channels_and_bundle(self):
        self.combined()
        paths = []
        def fetch(url, limit):
            relative = url.removeprefix(SITE.PAGES)
            paths.append(relative)
            data = (self.output / relative).read_bytes()
            self.assertLessEqual(len(data), limit)
            return data
        SITE.verify_served(self.output, fetch)
        self.assertIn("install", paths)
        self.assertIn("nightly/install", paths)
        self.assertIn("channels.json", paths)
        self.assertTrue(any(name.endswith(SITE.BUILD.ARCHIVE) for name in paths))
        def stale(url, limit):
            return b"stale" if url == SITE.PAGES + "install" else fetch(url, limit)
        with self.assertRaisesRegex(ValueError, "Served install differs"):
            SITE.verify_served(self.output, stale)

    def test_combined_endpoint_embeds_verified_available_channels_and_generic_source_only(self):
        result = self.combined()
        self.assertEqual(result["channels"]["stable"]["tag"], "v1.0.0")
        self.assertEqual(result["channels"]["nightly"]["tag"], "v1.0.0")
        namespace = {"__name__": "imported_bootstrap"}
        exec(compile((self.output / "install").read_bytes(), "install", "exec"), namespace)
        self.assertIsNone(namespace["EXPECTED_RELEASE"])
        self.assertEqual(namespace["CHANNEL_CATALOG"]["channels"], result["channels"])
        self.assertEqual(namespace["INSTALLER"], {"commit": "b" * 40, "manifestSha256": result["installerManifestSha256"]})
        installer = self.output / "installer" / ("b" * 40)
        manifest = SITE.BOOT.verify_installer_manifest((installer / SITE.BUILD.MANIFEST).read_bytes(), namespace["INSTALLER"])
        self.assertEqual(SITE.BOOT.verify_files((installer / SITE.BUILD.ARCHIVE).read_bytes(), manifest), {name: data for name, data in self.files.items() if SITE.BUILD.ALLOWED.fullmatch(name) and name not in SITE.BUILD.BUILD_ONLY})
        self.assertEqual((self.output / "stable/install").read_bytes(), self.assets["install-orbis.py"])
        self.assertEqual((self.output / "nightly/install").read_bytes(), self.assets["install-orbis.py"])
        self.assertEqual({p.name for p in self.output.iterdir()}, {"install", "channels.json", "stable", "nightly", "installer", "index.html", ".nojekyll", SITE.HISTORY})

    def test_saved_bootstrap_keeps_its_exact_package_after_head_changes(self):
        self.combined()
        old_bootstrap = (self.output / 'install').read_bytes()
        old_package = {p.name: p.read_bytes() for p in (self.output / 'installer' / ('b' * 40)).iterdir()}
        changed = dict(self.files)
        changed['scripts/orbis-install-ui.py'] += b'\n# updated installer\n'
        new_output = Path(self.temp.name) / 'next-site'
        def previous(url, limit):
            relative = url.removeprefix(SITE.PAGES)
            value = (self.output / relative).read_bytes()
            self.assertLessEqual(len(value), limit)
            return value
        def current(url, limit): return self.assets[url.rsplit('/', 1)[1]]
        def source(_, commit): return changed if commit == 'c' * 40 else self.files
        with mock.patch.object(SITE, 'head_commit', return_value='c' * 40), \
                mock.patch.object(SITE, 'tag_commit', return_value=self.release['commit']), \
                mock.patch.object(SITE.BUILD, 'committed_files', side_effect=source), \
                mock.patch.object(SITE.subprocess, 'run'):
            SITE.channel_site(Path(self.temp.name), [self.selected], new_output, current, previous_fetch=previous)
        self.assertEqual({p.name: p.read_bytes() for p in (new_output / 'installer' / ('b' * 40)).iterdir()}, old_package)
        namespace = {'__name__': 'saved_bootstrap'}
        exec(compile(old_bootstrap, 'saved-bootstrap', 'exec'), namespace)
        manifest = namespace['verify_installer_manifest'](old_package[SITE.BUILD.MANIFEST], namespace['INSTALLER'])
        self.assertEqual(namespace['verify_files'](old_package[SITE.BUILD.ARCHIVE], manifest), SITE.packaged_sources(self.files))
        records = json.loads((new_output / SITE.HISTORY).read_text())['installers']
        self.assertEqual(set(records), {'b' * 40, 'c' * 40})

    def test_history_migrates_from_the_existing_pinned_bootstrap_without_execution(self):
        self.combined()
        def previous(url, limit):
            if url.endswith(SITE.HISTORY): raise HTTPError(url, 404, 'missing', {}, None)
            return (self.output / 'install').read_bytes() + b"\nraise Exception('must not execute')\n"
        self.assertEqual(SITE.previous_installers(previous), {'b' * 40: json.loads((self.output / SITE.HISTORY).read_text())['installers']['b' * 40]})

    def test_history_errors_never_drop_old_pins_or_publish_unverified_bytes(self):
        def unavailable(url, limit): raise HTTPError(url, 503, 'unavailable', {}, None)
        with self.assertRaises(HTTPError): SITE.previous_installers(unavailable)
        for value in ({'schema': 'orbis.installer-history.v1', 'installers': {'not-a-commit': 'a' * 64}},
                      {'schema': 'unknown', 'installers': {}}):
            with self.assertRaises(ValueError): SITE.previous_installers(lambda *_: json.dumps(value).encode())
        assets = SITE.BUILD.build_installer(self.files, 'b' * 40)
        root = Path(self.temp.name) / 'retained'
        root.mkdir()
        with mock.patch.object(SITE.subprocess, 'run'), mock.patch.object(SITE.BUILD, 'committed_files', return_value=self.files):
            with self.assertRaises(ValueError):
                SITE.preserve_installers(Path(self.temp.name), root, {'b' * 40: 'f' * 64}, lambda url, _: assets[url.rsplit('/', 1)[1]])
        self.assertEqual(list(root.iterdir()), [])

    def test_bootstrap_uses_committed_head_while_release_assets_use_release_commit(self):
        repository = Path(self.temp.name) / "repository"
        repository.mkdir()
        def git(*args):
            return subprocess.check_output(["git", *args], cwd=repository, stderr=subprocess.DEVNULL, text=True).strip()
        git("init", "-q")
        git("config", "user.email", "test@example.invalid")
        git("config", "user.name", "Test")
        for name, data in self.files.items():
            path = repository / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        git("add", ".")
        git("commit", "-qm", "release")
        release_commit = git("rev-parse", "HEAD")
        self.release["commit"] = release_commit
        self.assets = {**SITE.BUILD.build(self.files, json.dumps(self.release).encode()), "release-manifest.json": json.dumps(self.release).encode()}
        self.selected["assets"] = [{"name": name, "browser_download_url": SITE.BASE + "download/" + self.release["tag"] + "/" + name, "state": "uploaded", "size": len(data), "digest": "sha256:" + SITE.BUILD.sha(data)} for name, data in self.assets.items()]
        launcher = repository / "scripts/install-orbis.py"
        launcher.write_bytes(launcher.read_bytes() + b"\n# committed bootstrap update\n")
        git("add", "scripts/install-orbis.py")
        git("commit", "-qm", "bootstrap update")
        launcher.write_bytes(launcher.read_bytes() + b"\n# uncommitted change\n")
        with mock.patch.object(SITE, "tag_commit", return_value=release_commit):
            SITE.channel_site(repository, [self.selected], self.output, lambda url, limit: self.assets[url.rsplit("/", 1)[1]])
        root = (self.output / "install").read_bytes()
        self.assertIn(b"# committed bootstrap update", root)
        self.assertNotIn(b"# uncommitted change", root)
        head = git("rev-parse", "HEAD")
        installer_folder = self.output / "installer" / head
        identity = {"commit": head, "manifestSha256": SITE.BUILD.sha((installer_folder / SITE.BUILD.MANIFEST).read_bytes())}
        manifest = SITE.BOOT.verify_installer_manifest((installer_folder / SITE.BUILD.MANIFEST).read_bytes(), identity)
        files = SITE.BOOT.verify_files((installer_folder / SITE.BUILD.ARCHIVE).read_bytes(), manifest)
        self.assertIn(b"# committed bootstrap update", files["scripts/install-orbis.py"])
        self.assertNotIn(b"# uncommitted change", files["scripts/install-orbis.py"])
        namespace = {"__name__": "imported_bootstrap"}
        exec(compile(root, "install", "exec"), namespace)
        self.assertEqual(namespace["INSTALLER"], identity)
        self.assertEqual((self.output / "stable/install").read_bytes(), self.assets["install-orbis.py"])
        self.assertEqual((self.output / "nightly/install").read_bytes(), self.assets["install-orbis.py"])

    def test_invalid_committed_head_templates_fail_closed(self):
        for source in (b"EXPECTED_RELEASE = None\n", b"EXPECTED_RELEASE = None\nCHANNEL_CATALOG = None\nCHANNEL_CATALOG = None\n", b"EXPECTED_RELEASE = None\nCHANNEL_CATALOG = None\ninvalid syntax !\n"):
            def sources(repository, commit):
                return self.files if commit == self.release["commit"] else {"scripts/install-orbis.py": source}
            with self.subTest(source=source), mock.patch.object(SITE, "head_commit", return_value="b" * 40), mock.patch.object(SITE, "tag_commit", return_value=self.release["commit"]), mock.patch.object(SITE.BUILD, "committed_files", side_effect=sources), self.assertRaises((ValueError, SyntaxError)):
                SITE.channel_site(Path(self.temp.name), [self.selected], self.output, lambda url, limit: self.assets[url.rsplit("/", 1)[1]])
            self.assertFalse(self.output.exists())

    def test_only_nightly_publishes_usable_root_without_inventing_stable(self):
        self.release["tag"] = "v1.0.1-beta.127"
        self.assets = {**SITE.BUILD.build(self.files, json.dumps(self.release).encode()), "release-manifest.json": json.dumps(self.release).encode()}
        self.selected = self.record(self.release["tag"])
        self.selected["assets"] = [{"name": name, "browser_download_url": SITE.BASE + "download/" + self.selected["tag_name"] + "/" + name, "state": "uploaded", "size": len(data), "digest": "sha256:" + SITE.BUILD.sha(data)} for name, data in self.assets.items()]
        result = self.combined()
        self.assertIsNone(result["channels"]["stable"])
        self.assertFalse((self.output / "stable").exists())
        self.assertTrue((self.output / "install").is_file())
        self.assertTrue((self.output / "nightly/install").is_file())

    def test_incomplete_newest_channel_prevents_all_publication_not_fallback(self):
        newer = self.record("v1.0.1-beta.128")
        with self.assertRaisesRegex(ValueError, "missing a unique"):
            self.combined([self.selected, newer])
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
