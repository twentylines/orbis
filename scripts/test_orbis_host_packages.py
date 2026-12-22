import importlib.util
import io
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


SPEC = importlib.util.spec_from_file_location("orbis_host_packages", Path(__file__).with_name("orbis-host-packages.py"))
assert SPEC and SPEC.loader
PACKAGES = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PACKAGES)


class PackageProgressTests(unittest.TestCase):
    def test_status_and_package_changes(self):
        kit = object.__new__(PACKAGES.PackageKit)
        kit.output = io.BytesIO()
        kit.pk = SimpleNamespace(ProgressType=SimpleNamespace(STATUS=1, PACKAGE_ID=2), status_enum_to_string=str)
        progress = SimpleNamespace(get_status=lambda: "install", get_package_id=lambda: "foo;1.0;x86_64;private")
        for kind in (1, 2, 1, 2):
            kit.progress(progress, kind)
        progress.get_package_id = lambda: "bar;1.1;noarch;private"
        kit.progress(progress, 2)
        self.assertEqual(kit.output.getvalue(), b"Install\nfoo 1.0 x86_64\nbar 1.1 noarch\n")

    def test_package_and_item_events_deduplicate_across_backends_without_repo_data(self):
        kit = object.__new__(PACKAGES.PackageKit)
        kit.output = io.BytesIO()
        kit.pk = SimpleNamespace(ProgressType=SimpleNamespace(STATUS=1, PACKAGE_ID=2, PACKAGE=3, ITEM_PROGRESS=4))
        ids = ["libzypp;17.2;x86_64;private", "pacman;7.0;x86_64;private",
                    "mintupdate;7.0;amd64;private", "kernel-core;6.9;aarch64;private"]
        for package_id in ids:
            pkg = SimpleNamespace(get_id=lambda: package_id, get_package_id=lambda: package_id)
            progress = SimpleNamespace(get_package_id=pkg.get_id, get_item_progress=lambda: pkg, get_package=lambda: pkg)
            for kind in (3, 4, 2, 4):
                kit.progress(progress, kind)
        kit.progress(SimpleNamespace(get_package=lambda: None), 3)
        kit.progress(SimpleNamespace(get_item_progress=lambda: None), 4)
        kit.progress(SimpleNamespace(get_package_id=lambda: "bad\nname;2;amd64;private"), 2)
        self.assertEqual(kit.output.getvalue().decode().splitlines(), [
            "libzypp 17.2 x86_64", "pacman 7.0 x86_64", "mintupdate 7.0 amd64", "kernel-core 6.9 aarch64",
        ])

    def test_status_only_backend_has_a_plan_before_install_and_does_not_claim_success_on_failure(self):
        kit = object.__new__(PACKAGES.PackageKit)
        kit.output = io.BytesIO()
        kit.transaction = mock.Mock(side_effect=ValueError("transaction stopped"))
        plan = {"selected": [], "operations": [
            {"packageId": "openssl;3.5;x86_64;private", "action": "upgrade"},
            {"packageId": "dependency;2;noarch;private", "action": "install"},
        ]}
        with self.assertRaisesRegex(ValueError, "transaction stopped"):
            kit.apply(plan)
        self.assertEqual(kit.output.getvalue(), b"Planned upgrade: openssl 3.5 x86_64\nPlanned install: dependency 2 noarch\n")


def package(name="service:arm64", *, security=True):
    origins = [SimpleNamespace(origin="Ubuntu", archive="noble-security" if security else "noble-updates", site="ports.ubuntu.com", trusted=True)]
    return SimpleNamespace(
        name=name.split(":")[0],
        fullname=name,
        is_installed=True,
        is_upgradable=True,
        installed=SimpleNamespace(version="1.0"),
        candidate=SimpleNamespace(version="1.1", size=12000, is_security_update=security, origins=origins),
    )


class HostPackagesTests(unittest.TestCase):
    def test_debian_and_pi_inventory_require_supported_release_and_apt(self):
        for distro, version, code in [('debian','12','bookworm'), ('debian','13','trixie'), ('raspbian','13','trixie'), ('ubuntu','22.04','jammy')]:
            release = {'ID': distro, 'VERSION_ID': version, 'VERSION_CODENAME': code}
            with (mock.patch.object(PACKAGES.platform, 'system', return_value='Linux'),
                  mock.patch.object(PACKAGES.platform, 'freedesktop_os_release', return_value=release),
                  mock.patch.object(PACKAGES.Path, 'is_file', return_value=True)):
                self.assertEqual(PACKAGES.require_apt_host(), release)
        with mock.patch.object(PACKAGES.platform, 'freedesktop_os_release', return_value={'ID':'arch'}):
            self.assertFalse(PACKAGES.smart_tools_supported())

    def test_pi_os_uses_image_identity_only_on_debian(self):
        with mock.patch.object(PACKAGES.Path, 'is_file', return_value=True):
            self.assertEqual(PACKAGES.system_name({'ID': 'debian', 'VERSION_ID': '13'}), 'Raspberry Pi OS 13')
            self.assertEqual(PACKAGES.system_name({'ID': 'fedora', 'PRETTY_NAME': 'Fedora Linux 45'}), 'Fedora Linux 45')
        with mock.patch.object(PACKAGES.Path, 'is_file', return_value=False):
            self.assertEqual(PACKAGES.system_name({'ID': 'debian', 'PRETTY_NAME': 'Debian 13'}), 'Debian 13')

    def test_debian_smart_review_checks_codename_even_when_archive_is_stable(self):
        smart = package("smartmontools")
        smart.is_installed = False
        origin = SimpleNamespace(trusted=True, origin="Debian", archive="stable", codename="trixie")
        smart.candidate.origins = [origin]
        release = {"ID": "debian", "VERSION_CODENAME": "trixie"}
        install = {"name": "smartmontools", "installedVersion": None, "candidateVersion": "1.1", "action": "install"}
        with (mock.patch.object(PACKAGES, "require_apt_host", return_value=release),
              mock.patch.object(PACKAGES, "apt_module", return_value=SimpleNamespace(Cache=lambda: {"smartmontools": smart})),
              mock.patch.object(PACKAGES, "simulate_install", return_value={"operations": [install]})):
            self.assertEqual(PACKAGES.simulate_smart_tools()["operations"], [install])
            origin.codename = "bookworm"
            with self.assertRaisesRegex(ValueError, "no trusted Debian"):
                PACKAGES.simulate_smart_tools()

    def test_smart_review_rejects_untrusted_candidates_and_unrelated_apt_operations(self):
        smart = package("smartmontools")
        smart.is_installed = False
        selected = {"name": "smartmontools", "installedVersion": None, "candidateVersion": "1.1"}
        install = {**selected, "action": "install"}
        with mock.patch.object(PACKAGES, "require_apt_host", return_value={"VERSION_CODENAME": "noble"}), mock.patch.object(
            PACKAGES, "apt_module", return_value=SimpleNamespace(Cache=lambda: {"smartmontools": smart})
        ), mock.patch.object(PACKAGES, "simulate_install", return_value={"operations": [install]}) as simulate:
            self.assertEqual(PACKAGES.simulate_smart_tools(), {"selected": [selected], "operations": [install]})
            simulate.assert_called_once_with([selected], new_packages=True)
            simulate.return_value = {"operations": [install, {**install, "name": "other"}]}
            with self.assertRaisesRegex(ValueError, "outside"):
                PACKAGES.simulate_smart_tools()
            smart.candidate.origins[0].trusted = False
            with self.assertRaisesRegex(ValueError, "no trusted Ubuntu candidate"):
                PACKAGES.simulate_smart_tools()

    def test_inventory_reports_candidate_versions_origins_and_cache_age(self):
        cache = [package(), package("tool:arm64", security=False)]
        result = PACKAGES.inventory_from_cache(
            cache,
            {"PRETTY_NAME": "Ubuntu 24.04.4 LTS"},
            checked_at="2026-10-15T00:00:00+00:00",
            indexes_at="2026-10-14T00:00:00+00:00",
            reboot_required=True,
        )
        self.assertEqual(result["packageCount"], 2)
        self.assertEqual(result["packages"][0]["name"], "service:arm64")
        self.assertEqual(result["packages"][0]["installedVersion"], "1.0")
        self.assertEqual(result["packages"][0]["candidateVersion"], "1.1")
        self.assertEqual(result["packages"][0]["downloadBytes"], 12000)
        self.assertEqual(result["packages"][0]["sources"][0]["archive"], "noble-security")
        self.assertTrue(result["rebootRequired"])
        self.assertNotEqual(result["checkedAt"], result["indexesUpdatedAt"])

    def test_non_upgradeable_packages_do_not_enter_inventory(self):
        not_installed = package("absent:arm64")
        not_installed.is_installed = False
        held = package("held:arm64")
        held.is_upgradable = False
        result = PACKAGES.inventory_from_cache(
            [not_installed, held], {}, checked_at="now", indexes_at=None, reboot_required=False
        )
        self.assertEqual(result["packageCount"], 0)

    def test_changelog_requires_a_current_candidate_and_passes_no_shell_arguments(self):
        item = package()
        cache = {item.fullname: item}
        with mock.patch.object(PACKAGES, "require_apt_host"), mock.patch.object(PACKAGES, "apt_module", return_value=SimpleNamespace(Cache=lambda: cache)):
            with self.assertRaisesRegex(ValueError, "invalid"):
                PACKAGES.changelog("service;rm")
            with self.assertRaisesRegex(ValueError, "not in"):
                PACKAGES.changelog("missing:arm64")
            with tempfile.TemporaryFile() as output:
                output.write(b"service (1.1) noble; urgency=medium\n\n  * Fixed issue\n")
                output.seek(0)
                with mock.patch.object(PACKAGES.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as run:
                    with mock.patch.object(PACKAGES.tempfile, "TemporaryFile", side_effect=lambda: output):
                        result = PACKAGES.changelog(item.fullname)
                self.assertTrue(result["available"])
                self.assertEqual(run.call_args.args[0], ["/usr/bin/apt-get", "changelog", "service:arm64=1.1"])

    def test_simulation_reviews_exact_pinned_upgrade_and_implicit_install(self):
        selected = PACKAGES.selected_candidates(["service:arm64"], {"service:arm64": package()})
        self.assertEqual(
            PACKAGES.apt_install_command(selected, simulate=True),
            ["/usr/bin/apt-get", "--no-remove", "--no-install-recommends", "--simulate", "install", "--only-upgrade", "--", "service:arm64=1.1"],
        )
        self.assertEqual(PACKAGES.apt_apply_command(selected)[-3:], ["--only-upgrade", "--", "service:arm64=1.1"])
        self.assertIn("Dpkg::Options::=--force-confold", PACKAGES.apt_apply_command(selected))
        operations = PACKAGES.parse_simulation(
            "Inst dependency (2.0 Ubuntu:24.04/noble-updates [arm64])\nInst service [1.0] (1.1 Ubuntu:24.04/noble-updates [arm64])\n",
            selected,
        )
        self.assertEqual([operation["action"] for operation in operations], ["install", "upgrade"])
        with self.assertRaisesRegex(ValueError, "removal"):
            PACKAGES.parse_simulation("Remv service [1.0]\n", selected)
        with self.assertRaisesRegex(ValueError, "omitted"):
            PACKAGES.parse_simulation("Inst other [1.0] (1.1 Ubuntu:24.04/noble-updates [arm64])\n", selected)

    def test_simulation_accepts_apt_transient_dependency_annotations(self):
        selected = [{"name": "service:arm64", "candidateVersion": "1:1.1~noble+1"}]
        operations = PACKAGES.parse_simulation(
            "Inst dependency (2.0 Ubuntu:24.04/noble-updates [arm64]) [service:arm64 helper:arm64 ]\n"
            "Inst service [1.0] (1:1.1~noble+1 Ubuntu:24.04/noble-updates [arm64]) "
            "[service:arm64 on dependency:arm64] []\n"
            "Conf dependency (2.0 Ubuntu:24.04/noble-updates [arm64])\n",
            selected,
        )
        self.assertEqual(operations, [
            {"name": "dependency", "installedVersion": None, "candidateVersion": "2.0", "action": "install"},
            {"name": "service", "installedVersion": "1.0", "candidateVersion": "1:1.1~noble+1", "action": "upgrade"},
        ])

    def test_simulation_annotations_do_not_allow_unknown_actions_or_changed_candidates(self):
        selected = [{"name": "service", "candidateVersion": "1.1"}]
        install = "Inst service [1.0] (1.1 Ubuntu:24.04/noble-updates [arm64])"
        for suffix in [" arbitrary", " [--option ]", " [service:arm64 does dependency:arm64]"]:
            with self.subTest(suffix=suffix), self.assertRaisesRegex(ValueError, "unrecognized install"):
                PACKAGES.parse_simulation(install + suffix, selected)
        for action in ["Remv", "Purg"]:
            with self.subTest(action=action), self.assertRaisesRegex(ValueError, "removal"):
                PACKAGES.parse_simulation(install + " []\n" + action + " other [2.0]\n", selected)
        with self.assertRaisesRegex(ValueError, "omitted or changed"):
            PACKAGES.parse_simulation(install.replace("(1.1", "(1.2") + " []", selected)

    def test_inventory_distinguishes_ready_deferred_and_unknown(self):
        cache = [package("service:arm64"), package("service:amd64"), package("deferred:arm64")]
        common = {"checked_at": "now", "indexes_at": None, "reboot_required": False}
        operations = [{"name": "service", "installedVersion": "1.0", "candidateVersion": "1.1", "action": "upgrade"}]
        result = PACKAGES.inventory_from_cache(cache, {}, **common, ready_operations=operations, native_architecture="arm64")
        self.assertEqual((result["packageCount"], result["readyPackageCount"], result["deferredPackageCount"]), (3, 1, 2))
        self.assertEqual([(item["name"], item["ready"]) for item in result["packages"]], [
            ("service:arm64", True), ("deferred:arm64", False), ("service:amd64", False),
        ])
        unavailable = PACKAGES.inventory_from_cache(cache, {}, **common)
        self.assertEqual(unavailable["readiness"], "unavailable")
        self.assertNotIn("readyPackageCount", unavailable)
        self.assertTrue(all("ready" not in item for item in unavailable["packages"]))

    def test_normal_upgrade_accepts_no_work_with_timeout_below_inventory_transport(self):
        with mock.patch.object(PACKAGES, "run_simulation", return_value="0 upgraded, 0 newly installed, 0 to remove.\n") as simulate:
            self.assertEqual(PACKAGES.normal_upgrade_operations(), [])
            simulate.assert_called_once_with(["/usr/bin/apt-get", "--simulate", "--no-remove", "upgrade"], 15)

    def test_upgrade_rejects_deferred_selection_and_implicit_upgrade_but_keeps_reviewed_install(self):
        cache = {name: package(name) for name in ("service:arm64", "deferred:arm64")}
        ready = {"name": "service", "installedVersion": "1.0", "candidateVersion": "1.1", "action": "upgrade"}
        new_dependency = {"name": "dependency", "installedVersion": None, "candidateVersion": "2.0", "action": "install"}
        deferred = {**ready, "name": "deferred"}
        with mock.patch.object(PACKAGES, "require_apt_host"), mock.patch.object(
            PACKAGES, "apt_module", return_value=SimpleNamespace(Cache=lambda: cache)
        ), mock.patch.object(PACKAGES, "native_apt_architecture", return_value="arm64"), mock.patch.object(
            PACKAGES, "normal_upgrade_operations", return_value=[ready]
        ), mock.patch.object(PACKAGES, "simulate_install") as simulate:
            with self.assertRaisesRegex(ValueError, "deferring"):
                PACKAGES.simulate_upgrades(["deferred:arm64"])
            simulate.assert_not_called()
            simulate.side_effect = [
                {"operations": [ready.copy(), deferred]},
                {"operations": [ready.copy(), new_dependency]},
                {"operations": [{**ready, "name": "service:amd64"}]},
            ]
            with self.assertRaisesRegex(ValueError, "outside"):
                PACKAGES.simulate_upgrades(["service:arm64"])
            result = PACKAGES.simulate_upgrades(["service:arm64"])
            self.assertEqual(result["operations"], [{**ready, "name": "service:arm64"}, new_dependency])
            with self.assertRaisesRegex(ValueError, "outside"):
                PACKAGES.simulate_upgrades(["service:arm64"])

    def test_simulation_rejects_malformed_or_untrusted_selection(self):
        item = package()
        with self.assertRaisesRegex(ValueError, "distinct"):
            PACKAGES.selected_candidates([item.fullname, item.fullname], {item.fullname: item})
        with self.assertRaisesRegex(ValueError, "invalid"):
            PACKAGES.selected_candidates(["--option"], {item.fullname: item})
        item.candidate.origins[0].trusted = False
        with self.assertRaisesRegex(ValueError, "trusted"):
            PACKAGES.selected_candidates([item.fullname], {item.fullname: item})



class PackageKitTests(unittest.TestCase):
    def setUp(self):
        self.manager = object.__new__(PACKAGES.PackageKit)
        self.manager.pk = SimpleNamespace(InfoEnum=SimpleNamespace(UPDATING=1, INSTALLING=2, REMOVING=3),
            TransactionFlagEnum=SimpleNamespace(ONLY_TRUSTED=1, SIMULATE=2))
        self.manager.client = mock.Mock()
        self.manager.inventory = mock.Mock(return_value={"packages": [
            {"name": "example:x86_64", "ready": True, "packageId": "example;2;x86_64;updates"},
            {"name": "dependency:x86_64", "ready": True, "packageId": "dependency;2;x86_64;updates"},
        ], "fullUpgradeOnly": False, "packageCount": 2})
        self.manager.call = mock.Mock()

    @staticmethod
    def action(name, kind, version="2"):
        return SimpleNamespace(get_id=lambda: f"{name};{version};x86_64;updates", get_name=lambda: name,
                               get_info=lambda: kind, get_version=lambda: version, get_arch=lambda: "x86_64")

    def test_trusted_simulation_reports_additional_changes_and_reuses_exact_ids(self):
        self.manager.call.return_value.get_package_array.return_value = [
            self.action("example", 1), self.action("dependency", 1), self.action("new", 2)]
        plan = self.manager.review(["example:x86_64"])
        self.assertEqual(len(plan["operations"]), 3)
        self.assertEqual(len(plan["selected"]), 1)
        self.manager.call.assert_called_once_with(self.manager.client.update_packages, 6, ["example;2;x86_64;updates"])
        self.manager.transaction(plan["selected"], simulate=False)
        self.manager.call.assert_called_with(self.manager.client.update_packages, 2, ["example;2;x86_64;updates"])

    def test_rejects_stale_selection_and_removals(self):
        for operations in [[self.action("example", 1, "3")], [self.action("example", 1), self.action("other", 3)]]:
            self.manager.call.return_value.get_package_array.return_value = operations
            with self.assertRaises(ValueError):
                self.manager.review(["example:x86_64"])

    def test_install_only_kernel_matches_exact_id_and_requires_the_installed_version(self):
        self.manager.call.return_value.get_package_array.return_value = [self.action("example", 2)]
        reviewed = self.manager.review(["example:x86_64"])
        self.assertEqual(reviewed["operations"][0]["action"], "upgrade")
        self.manager.pk.FilterEnum = SimpleNamespace(INSTALLED=1)
        items = self.manager.call.return_value.get_package_array
        items.return_value = [self.action("example", 2, "1")]
        with self.assertRaisesRegex(ValueError, "reviewed versions"):
            self.manager.verify_installed(reviewed["operations"])
        items.return_value.append(self.action("example", 2))
        self.manager.verify_installed(reviewed["operations"])

    def test_allows_old_kernel_rotation_but_blocks_running_kernel_and_other_removals(self):
        self.manager.inventory.return_value = {"packages": [
            {"name": "kernel-core:x86_64", "ready": True, "packageId": "kernel-core;7.3.10-300.fc45;x86_64;updates"},
        ], "fullUpgradeOnly": False, "packageCount": 1}
        self.manager.call.return_value.get_package_array.return_value = [
            self.action("kernel-core", 2, "7.3.10-300.fc45"),
            self.action("kernel-core", 3, "7.2.11-300.fc45"),
        ]
        with mock.patch.object(PACKAGES.platform, "release", return_value="7.3.5-300.fc45.x86_64"):
            reviewed = self.manager.review(["kernel-core:x86_64"])
            self.assertEqual(len(reviewed["operations"]), 1)
            self.assertEqual(reviewed["operations"][0]["candidateVersion"], "7.3.10-300.fc45")
        with mock.patch.object(PACKAGES.platform, "release", return_value="7.2.11-300.fc45.x86_64"):
            with self.assertRaisesRegex(ValueError, "removals"):
                self.manager.review(["kernel-core:x86_64"])
        self.manager.call.return_value.get_package_array.return_value = [
            self.action("kernel-core", 2, "7.3.10-300.fc45"),
            self.action("other-pkg", 3, "1.0"),
        ]
        with mock.patch.object(PACKAGES.platform, "release", return_value="7.3.5-300.fc45.x86_64"):
            with self.assertRaisesRegex(ValueError, "removals"):
                self.manager.review(["kernel-core:x86_64"])

    def test_only_offer_fixed_tools_on_supported_mutable_hosts_with_missing_bindings(self):
        with (mock.patch.object(PACKAGES.platform, "freedesktop_os_release") as release,
              mock.patch.object(PACKAGES, "smart_tools_supported", return_value=False),
              mock.patch.object(PACKAGES, "packagekit_supported", return_value=False) as ready,
              mock.patch.object(Path, "is_file", return_value=True),
              mock.patch.object(Path, "exists", return_value=False) as immutable):
            for distro, manager, package in [("arch", "pacman", "packagekit"), ("fedora", "dnf", "PackageKit"),
                                              ("opensuse-leap", "zypper", "PackageKit"), ("linuxmint", "apt-get", "packagekit")]:
                release.return_value = {"ID": distro}
                command, names = PACKAGES.setup_tools()
                self.assertEqual(command[0], "/usr/bin/" + manager)
                self.assertIn(package, names)
            release.return_value = {"ID": "raspbian", "VERSION_ID": "13", "VERSION_CODENAME": "trixie"}
            self.assertEqual(PACKAGES.setup_tools()[1], ["python3-apt"])
            release.return_value = {"ID": "unknown"}
            self.assertIsNone(PACKAGES.setup_tools())
            release.return_value = {"ID": "fedora"}
            immutable.return_value = True
            self.assertIsNone(PACKAGES.setup_tools())
            immutable.return_value = False
            ready.return_value = True
            self.assertIsNone(PACKAGES.setup_tools())

    def test_arch_requires_one_full_upgradable_set(self):
        self.manager.inventory.return_value["fullUpgradeOnly"] = True
        with self.assertRaises(ValueError):
            self.manager.review(["example:x86_64"])
        self.manager.call.assert_not_called()
        self.manager.call.return_value.get_package_array.return_value = [self.action("example", 1), self.action("dependency", 1)]
        self.assertEqual(len(self.manager.review(["example:x86_64", "dependency:x86_64"])["selected"]), 2)

    def test_apply_completes_when_trailing_packagekit_error_leaves_all_versions_installed(self):
        checked = {
            "selected": [{"name": "kernel-core:x86_64", "packageId": "kernel-core;7.3.10-300.fc45;x86_64;updates"}],
            "operations": [{"name": "kernel-core:x86_64", "candidateVersion": "7.3.10-300.fc45",
                            "packageId": "kernel-core;7.3.10-300.fc45;x86_64;updates", "action": "install"}],
        }
        self.manager.output = None
        self.manager.pk.RestartEnum = SimpleNamespace(SYSTEM=3, SECURITY_SYSTEM=4)
        self.manager.transaction = mock.Mock(side_effect=ValueError("PackageKit could not complete this transaction."))
        self.manager.verify_installed = mock.Mock()
        with mock.patch.object(PACKAGES, "RESTART_MARKER") as marker:
            self.manager.apply(checked)
        self.manager.verify_installed.assert_called_once_with(checked["operations"])
        marker.touch.assert_called_once_with(mode=0o600)

        self.manager.verify_installed = mock.Mock(side_effect=ValueError("PackageKit did not confirm the reviewed versions."))
        with mock.patch.object(PACKAGES, "RESTART_MARKER") as marker:
            with self.assertRaisesRegex(ValueError, "could not complete"):
                self.manager.apply(checked)
            marker.touch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
