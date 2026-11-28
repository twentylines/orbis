import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch


spec = importlib.util.spec_from_file_location("gate", Path(__file__).resolve().parents[1] / ".github/scripts/orbis-ota-release-gate.py")
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)
SOURCE = "1" * 40
ENV = {"GITHUB_SHA": SOURCE, "DRAFT_BRIDGE_TAG": "v0.9.2-beta.20", "DRAFT_TARGET_TAG": "v0.9.2-beta.21",
       "DRAFT_BRIDGE_RUN": "20", "DRAFT_TARGET_RUN": "21"}
CASES = gate.REQUIRED_CASES
RUNS = {case: index for index, case in enumerate(sorted(CASES), 101)}


def terminal(case, arch="amd64"):
    phase, *requirements = gate.CASES[case]
    return {
        "schema": "orbis.official-upgrade-runtime.v1", "passed": True, "phase": phase,
        "draftRehearsal": case, "rehearsalArchitecture": arch, "draftPublisherRuns": [20, 21], "markerChecks": 2,
        "draftSourceDigest": "sha256:" + "a" * 64, "draftTargetDigest": "sha256:" + "b" * 64,
        "draftAssetDigests": {ENV[f"DRAFT_{role.upper()}_TAG"]: {
            name: "sha256:" + "0" * 64 for name in gate.release_assets(role)
        } for role in ("bridge", "target")},
        "legacyStartTag": gate.LEGACY_START[0], "legacyStartDigest": gate.LEGACY_START[1],
        "legacyBridgeProgress": {"boundToTerminalOperation": True, "boundSamples": 110,
                                 "missingSamplesBetweenBoundReads": 0, "operations": ["bridge-operation"]},
        "targetProgress": {"boundToTerminalOperation": True, "boundSamples": 120,
                           "missingSamplesBetweenBoundReads": 0, "operations": ["target-operation"]},
        "runtipi": "4.12.0", "draftManifestAsset": "qualified-release-manifest.json",
        "target": ENV["DRAFT_TARGET_TAG"], "targetCommit": SOURCE, "targetDigest": "sha256:" + "b" * 64,
        **dict.fromkeys(requirements, True)
    }


def seal(case, data=None):
    base = case.removesuffix("-arm64")
    arch = "amd64" if base == case else "arm64"
    return gate.rehearsal_receipt(data if data is not None else terminal(base, arch),
                                  dict(ENV, DRAFT_UPGRADE_CASE=base, DRAFT_ARCHITECTURE=arch))


class UpgradeReleaseGateTest(unittest.TestCase):
    def test_every_rehearsal_can_seal_its_report(self):
        for case in CASES | {gate.PUBLIC}:
            with self.subTest(case=case):
                approval = seal(case)
                self.assertEqual(approval["case"], case)
                self.assertEqual(set(approval["target"]["assets"]), set(gate.release_assets("target")))

    def test_arm64_is_required_and_cannot_be_claimed_by_an_amd64_rehearsal(self):
        case = "adopted-layout-updates"
        self.assertIn(case + "-arm64", CASES)
        with self.assertRaises(gate.Refused):
            seal(case + "-arm64", terminal(case, "amd64"))

    def test_install_effect_and_progress_evidence_are_required(self):
        case = "adopted-layout-updates"
        failures = {"markerChecks": 1, "adoptedLayoutUpgradeVerified": False, "passed": False,
                    "draftPublisherRuns": [19, 21], "targetProgress": {"boundToTerminalOperation": True,
                    "boundSamples": 50, "missingSamplesBetweenBoundReads": 1}}
        for field, bad in failures.items():
            with self.subTest(field=field), self.assertRaises(gate.Refused):
                seal(case, {**terminal(case), field: bad})

    def test_public_result_must_prove_legacy_safe_discovery_of_the_qualified_manifest(self):
        for bad in ({"legacyQualifiedTargetHiddenVerified": False}, {"draftManifestAsset": "release-manifest.json"},
                    {"targetCommit": "f" * 40}, {"targetDigest": "sha256:" + "c" * 64}):
            with self.subTest(bad=bad), self.assertRaises(gate.Refused):
                seal(gate.PUBLIC, {**terminal(gate.PUBLIC), **bad})

    def test_completed_cli_bootstrap_cannot_replace_updates_from_the_legacy_release(self):
        for case in gate.LEGACY_CASES:
            self.assertIn(case, CASES)
            self.assertIn(case + "-arm64", CASES)
            for changed in (
                {"legacyBridgeViaUpdatesVerified": False},
                {"legacyStartTag": "v0.9.0"},
                {"legacyStartDigest": "sha256:" + "a" * 64},
                {"legacyBridgeProgress": {**terminal(case)["legacyBridgeProgress"], "missingSamplesBetweenBoundReads": 1}},
                {"legacyBridgeProgress": {**terminal(case)["legacyBridgeProgress"], "operations": ["target-operation"]}},
            ):
                with self.subTest(case=case, changed=changed), self.assertRaises(gate.Refused):
                    seal(case, {**terminal(case), **changed})
        enrolled_only = {case: run for case, run in RUNS.items() if not case.startswith("legacy-")}
        with patch.object(gate, "download_receipt") as download, self.assertRaises(gate.Refused):
            gate.chosen_pair(enrolled_only, None, Path("."))
        download.assert_not_called()

    def test_requires_distinct_run_for_every_case_before_accessing_github(self):
        with patch.object(gate, "download_receipt") as download:
            for runs in ({}, dict.fromkeys(CASES, 100), {**RUNS, "arbitrary-case": 100}):
                with self.subTest(runs=runs), self.assertRaises(gate.Refused):
                    gate.chosen_pair(runs, None, Path("."))
            with self.assertRaises(gate.Refused):
                gate.chosen_pair(RUNS, next(iter(RUNS.values())), Path("."))
            download.assert_not_called()

    def test_every_case_must_refer_to_the_same_installer_bytes_and_core(self):
        altered = "adopted-layout-updates"

        def download(run, case, work):
            receipt = seal(case)
            if case == altered:
                receipt["bridge"]["assets"]["install-orbis.py"] = "sha256:" + "f" * 64
            return receipt

        with patch.object(gate, "download_receipt", side_effect=download), self.assertRaises(gate.Refused):
            gate.chosen_pair(RUNS, None, Path("."))

    def test_exact_sealed_assets_cannot_be_replaced_before_publication(self):
        receipt = seal("adopted-layout-updates")
        asset_values = receipt["target"]["assets"]
        listed = [{"name": name, "size": 10, "digest": digest} for name, digest in asset_values.items()]
        next(item for item in listed if item["name"] == "install-orbis.py")["digest"] = "sha256:" + "f" * 64
        response = {"tagName": ENV["DRAFT_TARGET_TAG"], "isDraft": True, "isPrerelease": True, "assets": listed}
        reader = Mock()
        reader.git_tag_commit.return_value = SOURCE
        with patch.object(gate, "workflow", return_value={"head_sha": SOURCE}), \
             patch.object(gate, "gh", return_value=json.dumps(response)) as gh, self.assertRaises(gate.Refused):
            gate.release(receipt["target"], SOURCE, "4.12.0", True, Path("."), reader)
        self.assertEqual(gh.call_count, 1)
        self.assertEqual(gh.call_args.args[:2], ("release", "view"))

    def test_public_rehearsal_controls_which_of_the_verified_pair_becomes_visible(self):
        for public_run, expected in ((None, ENV["DRAFT_TARGET_TAG"]), (1001, ENV["DRAFT_BRIDGE_TAG"])):
            reader = Mock()
            reader.PLAN.POLICY.version_order.return_value = -1
            with self.subTest(public_run=public_run), tempfile.TemporaryDirectory() as tmp, \
                 patch.dict(gate.os.environ, {"GITHUB_SHA": SOURCE, "GITHUB_REPOSITORY": gate.REPO,
                                              "GITHUB_REF": "refs/heads/main"}), \
                 patch.object(gate, "run", return_value=SOURCE.encode()), \
                 patch.object(gate, "gh", side_effect=[json.dumps({"object": {"sha": SOURCE}}), b""]) as gh, \
                 patch.object(gate, "load_script", return_value=reader), \
                 patch.object(gate, "chosen_pair", return_value=seal("adopted-layout-updates")), \
                 patch.object(gate, "release") as release:
                directory = Path(tmp)
                gate.promote(RUNS, public_run, directory / "output", directory)
                self.assertEqual([call.args[3] for call in release.call_args_list], [True, public_run is None])
                self.assertEqual(gh.call_args.args[:3], ("release", "edit", expected))

    def test_moved_main_refuses_publication_even_after_all_rehearsals_pass(self):
        reader = Mock()
        reader.PLAN.POLICY.version_order.return_value = -1
        with patch.dict(gate.os.environ, {"GITHUB_SHA": SOURCE, "GITHUB_REPOSITORY": gate.REPO,
                                          "GITHUB_REF": "refs/heads/main"}), \
             patch.object(gate, "run", return_value=SOURCE.encode()), \
             patch.object(gate, "gh", return_value=json.dumps({"object": {"sha": "2" * 40}})) as gh, \
             patch.object(gate, "load_script", return_value=reader), \
             patch.object(gate, "chosen_pair", return_value=seal("adopted-layout-updates")), \
             patch.object(gate, "release"), self.assertRaises(gate.Refused):
            gate.promote(RUNS, None, Path("."), Path("."))
        self.assertEqual(gh.call_count, 1)
        self.assertEqual(gh.call_args.args[0], "api")


if __name__ == "__main__":
    unittest.main()
