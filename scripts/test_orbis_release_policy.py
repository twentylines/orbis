import importlib.util
import json
import runpy
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("orbis_release_policy", Path(__file__).with_name("orbis-release-policy.py"))
assert SPEC and SPEC.loader
POLICY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(POLICY)
FIXTURES = json.loads((ROOT / "packages/common/src/schemas/fixtures/orbis-release-policy.json").read_text(encoding="utf-8"))


class OrbisReleasePolicyTests(unittest.TestCase):
    def test_installer_only_for_untested_or_major_upgrades(self):
        required = POLICY.installer_required
        self.assertTrue(required('v0.9.12', 'v0.9.14'))
        self.assertFalse(required('v0.9.13', 'v0.9.14'))
        self.assertTrue(required('v0.9.13', 'v0.9.15-beta.1'))
        self.assertFalse(required('v0.9.14', 'v0.9.15-beta.1'))
        self.assertTrue(required('v0.9.12', 'v0.9.14', 'v0.9.13'))
        self.assertFalse(required('v0.9.13', 'v0.9.14', 'v0.9.13'))
        self.assertFalse(required('v0.9.14-rc.3', 'v0.9.14', 'v0.9.13'))
        self.assertTrue(required('v0.9.14', 'v1.0.0'))
        self.assertFalse(required('v1.0.0', 'v0.9.14', 'v0.9.13'))
        self.assertFalse(required('v0.9.12', 'v0.9.13'))

    def test_shared_labels_across_installer_and_publisher(self):
        launcher = runpy.run_path(str(ROOT / "scripts/install-orbis.py"))
        guided = runpy.run_path(str(ROOT / "scripts/orbis-install-ui.py"))
        for tag, expected in FIXTURES["labels"].items():
            with self.subTest(tag=tag):
                self.assertEqual(POLICY.display_version(POLICY.parse_published_tag(tag)), expected)
                self.assertEqual(launcher["display_release"](tag), expected)
                self.assertEqual(guided["display_release"](tag), expected)
                self.assertEqual(guided["display_release"](tag[1:]), expected)

    def test_shared_version_classification_fixtures(self):
        for case in FIXTURES["versions"]:
            with self.subTest(version=case["version"]):
                parsed = POLICY.parse_version(case["version"])
                self.assertEqual(parsed, case["parsed"])
                self.assertEqual(POLICY.is_published_release_tag(case["version"]), case["published"])
                self.assertEqual(POLICY.is_stable_release_tag(case["version"]), case["stable"])
                for channel in ("stable", "nightly"):
                    self.assertEqual(POLICY.release_allowed_on_channel(case["version"], channel), case[channel])

    def test_shared_downgrade_fixtures(self):
        for case in FIXTURES["downgrades"]:
            with self.subTest(case=case):
                self.assertEqual(
                    POLICY.downgrade_allowed_on_channel(case["target"], case["installed"], case["channel"]),
                    case["allowed"],
                )

    def test_version_order_uses_numeric_base_and_beta_rc_stable_precedence(self):
        for case in FIXTURES["order"]:
            with self.subTest(case=case):
                self.assertEqual(POLICY.version_order(case["first"], case["second"]), case["result"])


if __name__ == "__main__":
    unittest.main()
