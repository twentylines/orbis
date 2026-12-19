import copy
import contextlib
import importlib.util
import io
import json
import os
import tarfile
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


BUILD = load("orbis-installer-bundle")
BOOT = load("install-orbis")
FIXTURE_OWNER = os.geteuid()


class BundleTests(unittest.TestCase):
    def setUp(self):
        self.release = {"schema": "orbis.release.v1", "image": "ghcr.io/twentylines/orbis", "tag": "v0.1.0-beta.65", "commit": "a" * 40, "digest": "sha256:" + "b" * 64, "installationProtocol": "orbis.installation-state.v1", "runtipiCompatibility": "4.10.1"}
        self.release_bytes = json.dumps(self.release).encode()
        self.files = {name: b"# owned test source\n" for name in BUILD.REQUIRED}
        self.files["scripts/install-orbis.py"] = Path(__file__).with_name("install-orbis.py").read_bytes()
        self.assets = BUILD.build(self.files, self.release_bytes)
        self.manifest = json.loads(self.assets[BUILD.MANIFEST])
        self.identity = {"tag": self.release["tag"], "commit": self.release["commit"], "manifestSha256": BUILD.sha(self.assets[BUILD.MANIFEST])}

    def test_stage_and_exec_failure_remove_only_the_new_installer_workspace(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(BOOT, "OWNER", FIXTURE_OWNER):
            parent = Path(folder)
            retained = parent / "existing-recovery"
            retained.mkdir()
            witness = retained / "approved.json"
            witness.write_bytes(b"retained")

            def run():
                BOOT._stage_and_run_installer(parent, "release-", mode="release", identity=self.identity,
                    channel="stable", release=self.release_bytes, manifest=self.assets[BUILD.MANIFEST],
                    archive=self.assets[BUILD.ARCHIVE], files=self.files, remaining=[])

            def fail_copy(destination, **_):
                (destination / BUILD.ARCHIVE).write_bytes(b"incomplete")
                (destination / "foreign-recovery").symlink_to(retained, target_is_directory=True)
                raise OSError("staging ran out of space")

            with (mock.patch.object(BOOT, "stage_verified_installer", side_effect=fail_copy),
                  self.assertRaisesRegex(OSError, "staging ran out of space")):
                run()
            self.assertEqual(set(parent.iterdir()), {retained})

            with (mock.patch.object(BOOT, "OWNER", FIXTURE_OWNER),
                  mock.patch.object(BOOT.os, "execv", side_effect=OSError("exec was refused")),
                  self.assertRaisesRegex(OSError, "exec was refused")):
                run()
            self.assertEqual(set(parent.iterdir()), {retained})
            self.assertEqual(witness.read_bytes(), b"retained")

    def test_same_release_reuses_selection_and_lock_and_preserves_its_recovery_files(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(BOOT, "OWNER", FIXTURE_OWNER):
            parent = Path(folder).resolve()

            def run():
                BOOT._stage_and_run_installer(parent, "release-", mode="release", identity=self.identity,
                    channel="nightly", release=self.release_bytes, manifest=self.assets[BUILD.MANIFEST],
                    archive=self.assets[BUILD.ARCHIVE], files=self.files, remaining=["--yes"])

            def execute(_python, arguments):
                destination = Path(arguments[5])
                lock = int(arguments[8].split("=", 1)[1])
                self.assertTrue(os.get_inheritable(lock))
                self.assertTrue(os.path.samestat(os.fstat(lock), destination.parent.stat()))
                with self.assertRaisesRegex(ValueError, "already running"):
                    run()

            with mock.patch.object(BOOT.os, "execv", side_effect=execute) as launch:
                run()
                first = launch.call_args.args[1]
                destination = Path(first[5])
                journal = destination / "transactions"
                journal.mkdir()
                witness = journal / "checkpoint"
                witness.write_bytes(b"retained")
                identity = destination.stat()
                run()
                second = launch.call_args.args[1]
                self.assertEqual(first[5:8], second[5:8])
                self.assertEqual(list(parent.iterdir()), [destination.parent])
                self.assertTrue(os.path.samestat(identity, destination.stat()))
                self.assertEqual(witness.read_bytes(), b"retained")
            with (mock.patch.object(BOOT.os, "execv", side_effect=OSError("resume interrupted")),
                  self.assertRaisesRegex(OSError, "resume interrupted")):
                run()
            self.assertEqual(witness.read_bytes(), b"retained")

    def test_inspect_propagates_exit_and_removes_the_stage_after_held_execution(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(BOOT, "OWNER", FIXTURE_OWNER):
            parent = Path(folder)

            def inspect(arguments, *, pass_fds, check):
                self.assertEqual(arguments[3], f"/proc/self/fd/{pass_fds[0]}")
                self.assertEqual(arguments[4], "--continue-verified-installer")
                self.assertEqual(arguments[-1], "--inspect")
                self.assertFalse(check)
                self.assertTrue((Path(arguments[5]) / BOOT.SOURCE_SELECTION).is_file())
                self.assertGreater(os.fstat(pass_fds[0]).st_size, 0)
                return BOOT.subprocess.CompletedProcess(arguments, 9)

            with mock.patch.object(BOOT.subprocess, "run", side_effect=inspect), self.assertRaises(SystemExit) as exit:
                BOOT._stage_and_run_installer(parent, "release-", mode="release", identity=self.identity,
                    channel="stable", release=self.release_bytes, manifest=self.assets[BUILD.MANIFEST],
                    archive=self.assets[BUILD.ARCHIVE], files=self.files, remaining=["--inspect"])
            self.assertEqual(exit.exception.code, 9)
            self.assertEqual(list(parent.iterdir()), [])

    def test_socket_recovery_is_required_by_new_producers_without_changing_historical_readers(self):
        name = 'scripts/orbis-host-docker-socket-recovery.py'
        self.assertIn(name, BUILD.REQUIRED)
        self.assertIn(name, self.manifest['files'])
        self.assertEqual(BOOT.verify_files(self.assets[BUILD.ARCHIVE], self.manifest)[name], self.files[name])
        with self.assertRaises(ValueError):
            BUILD.build({key: value for key, value in self.files.items() if key != name}, self.release_bytes)
        # Earlier v3 packages did not have this helper. Their original member
        # requirements and ceiling still apply when reading their pinned bytes.
        old_files = {key: value for key, value in self.files.items() if key != name}
        old_archive = BUILD.archive(old_files)
        old_manifest = {**self.manifest, 'schema': 'orbis.installer-bundle.v3',
                        'files': BUILD.file_records(old_files), 'archiveBytes': len(old_archive),
                        'archiveSha256': BUILD.sha(old_archive)}
        body = json.dumps(old_manifest).encode()
        identity = {**self.identity, 'manifestSha256': BUILD.sha(body)}
        verified = BOOT.verify_manifest(body, identity)
        self.assertEqual(BOOT.verify_files(old_archive, verified), old_files)

    def test_native_app_driver_dependencies_are_required_and_retained_in_bundle(self):
        names = {'orbis-host-retained-app-driver.py', 'orbis-host-retained-app-effects.py', 'orbis-host-app-create-intent.py',
                 'orbis-host-app-port-policy.py', 'orbis-host-app-port-observer.py', 'orbis-host-app-inet-diag.py',
                         'orbis-host-time-machine-capabilities.py'}
        expected = {'scripts/' + name for name in names}
        self.assertTrue(expected <= BUILD.REQUIRED & BOOT.REQUIRED)
        verified = BOOT.verify_manifest(self.assets[BUILD.MANIFEST], self.identity)
        self.assertTrue(expected <= set(verified['files']))
        for name in expected:
            with self.subTest(name=name), self.assertRaises(ValueError):
                BUILD.build({key: data for key, data in self.files.items() if key != name}, self.release_bytes)

    def test_current_restore_dependencies_are_required_in_both_bundle_types(self):
        names = {'scripts/orbis-host-core-pg-profiles.py', 'scripts/orbis-host-core-clean-target-reconcile.py'}
        self.assertTrue(names <= BUILD.REQUIRED)
        manifest = BOOT.verify_manifest(self.assets[BUILD.MANIFEST], self.identity)
        self.assertTrue(names <= set(manifest['files']))
        for name in names:
            missing = {key: data for key, data in self.files.items() if key != name}
            with self.subTest(name=name, kind='release'), self.assertRaises(ValueError):
                BUILD.build(missing, self.release_bytes)
            with self.subTest(name=name, kind='independent'), self.assertRaises(ValueError):
                BUILD.build_installer(missing, 'c' * 40)

    def test_restoration_review_bridge_is_required_without_changing_legacy_requirements(self):
        names = {'scripts/orbis-host-core-restoration-review.py', 'scripts/orbis-host-core-reconciliation-service.py',
                 'scripts/orbis-host-core-preparation-service.py', 'scripts/orbis-host-core-local-inspection-service.py'}
        self.assertTrue(names <= BUILD.REQUIRED & BOOT.REQUIRED)
        self.assertFalse(names & BUILD.LEGACY_REQUIRED)
        self.assertFalse(names & BOOT.LEGACY_REQUIRED)
        for name in names:
            missing = {key: value for key, value in self.files.items() if key != name}
            with self.subTest(name=name, kind='release'), self.assertRaises(ValueError):
                BUILD.build(missing, self.release_bytes)
            with self.subTest(name=name, kind='independent'), self.assertRaises(ValueError):
                BUILD.build_installer(missing, 'c' * 40)

    def test_reset_authority_is_required_by_release_and_independent_installer_bundles(self):
        name = 'scripts/orbis-reset-authority.py'
        self.assertIn(name, BUILD.REQUIRED & BOOT.REQUIRED)
        missing = {key: data for key, data in self.files.items() if key != name}
        with self.assertRaises(ValueError):
            BUILD.build(missing, self.release_bytes)
        with self.assertRaises(ValueError):
            BUILD.build_installer(missing, 'c' * 40)

    def test_volume_helpers_are_required_without_shipping_release_build_tools(self):
        expected = {'scripts/orbis-host-volume-' + name + '.py' for name in ('capture', 'engine', 'inventory', 'service')}
        expected.add('scripts/orbis-app-volume-authority.py')
        self.assertTrue(expected <= BUILD.REQUIRED & BOOT.REQUIRED)
        repository = Path(__file__).resolve().parent.parent
        files = {str(file.relative_to(repository)): file.read_bytes() for file in (repository / 'scripts').iterdir()
                 if file.is_file() and BUILD.ALLOWED.fullmatch(str(file.relative_to(repository)))}
        unit = 'packaging/systemd/orbis-host.service'; files[unit] = (repository / unit).read_bytes()
        values = BUILD.sources(files)
        self.assertFalse(BUILD.BUILD_ONLY & set(values))
        self.assertTrue(expected <= set(values))
        for name in expected:
            with self.subTest(name=name), self.assertRaises(ValueError): BUILD.sources({key: body for key, body in files.items() if key != name})

    def test_proxy_adoption_is_required_and_source_bound_in_both_packages(self):
        name = 'scripts/orbis-proxy-adoption.py'
        self.assertIn(name, BUILD.REQUIRED & BOOT.REQUIRED)
        missing = {key: data for key, data in self.files.items() if key != name}
        with self.assertRaises(ValueError): BUILD.sources(missing)
        for build in (lambda: BUILD.build(self.files, self.release_bytes),
                      lambda: BUILD.build_installer(self.files, 'c' * 40)):
            assets = build()
            manifest = json.loads(assets[BUILD.MANIFEST])
            verified = BOOT.verify_files(assets[BUILD.ARCHIVE], manifest)
            self.assertEqual(verified[name], self.files[name])

    def validate_manifest_value(self, value):
        data = json.dumps(value).encode()
        identity = {**self.identity, "manifestSha256": BUILD.sha(data)}
        return BOOT.verify_manifest(data, identity)

    def tar(self, entries):
        output = io.BytesIO()
        with tarfile.open(fileobj=output, mode="w:gz") as archive:
            for entry, content in entries:
                archive.addfile(entry, io.BytesIO(content) if content is not None else None)
        data = output.getvalue()
        return data, {**self.manifest, "archiveBytes": len(data), "archiveSha256": BUILD.sha(data)}

    def test_platform_guard_accepts_only_64_bit_arm64_or_amd64_linux(self):
        for machine in ("aarch64", "arm64", "x86_64", "amd64"):
            with self.subTest(machine=machine), mock.patch.object(BOOT.sys, "platform", "linux"), mock.patch.object(BOOT.os, "geteuid", return_value=0), mock.patch.object(BOOT.platform, "machine", return_value=machine), mock.patch.object(BOOT.sys, "maxsize", 2**63 - 1):
                BOOT.require_supported_host()

    def test_unsupported_cpu_or_32_bit_userland_stops_before_network_or_private_writes(self):
        for machine, maximum in (("armv7l", 2**31 - 1), ("aarch64", 2**31 - 1), ("i686", 2**63 - 1), ("riscv64", 2**63 - 1)):
            with self.subTest(machine=machine, maximum=maximum), mock.patch.object(BOOT.sys, "argv", ["installer"]), mock.patch.object(BOOT.sys, "platform", "linux"), mock.patch.object(BOOT.os, "geteuid", return_value=0), mock.patch.object(BOOT.platform, "machine", return_value=machine), mock.patch.object(BOOT.sys, "maxsize", maximum), mock.patch.object(BOOT, "fetch") as fetch, mock.patch.object(BOOT, "private_directory") as private:
                with self.assertRaisesRegex(ValueError, "64-bit"):
                    BOOT.main()
                fetch.assert_not_called(); private.assert_not_called()

    def test_channel_prompt_uses_human_versions_with_canonical_selection_unchanged(self):
        self.assertEqual(BOOT.display_release("v1.2.3"), "1.2.3")
        self.assertEqual(BOOT.display_release("v0.1.0-beta.126"), "0.1.0 beta 126")
        for tag, expected in [("v0.5.0-beta.1","0.5.0 beta 1"),("v1.1.0-beta.2","1.1.0 beta 2"),("v1.1.3-beta.2","1.1.3 beta 2"),("v0.5.0-rc.1","0.5.0 GC"),("v0.9.14-rc.2","0.9.14 GC.2"),("v1.2.0","1.2.0")]:
            self.assertEqual(BOOT.display_release(tag),expected)
            self.assertEqual(BOOT.release_channel(tag),"stable" if "-" not in tag else "nightly")
        with self.assertRaises(ValueError): BOOT.display_release("v1.0.0\nprivate")

    def test_head_installer_bundle_is_verified_independently_of_a_release(self):
        commit = "c" * 40
        assets = BUILD.build_installer(self.files, commit)
        self.assertEqual(set(assets), {BUILD.ARCHIVE, BUILD.MANIFEST})
        identity = {"commit": commit, "manifestSha256": BUILD.sha(assets[BUILD.MANIFEST])}
        manifest = BOOT.verify_installer_manifest(assets[BUILD.MANIFEST], identity)
        self.assertEqual(manifest["schema"], BUILD.INSTALLER_SCHEMA)
        self.assertEqual(manifest["installerCommit"], commit)
        self.assertNotIn("releaseManifestSha256", manifest)
        self.assertEqual(BOOT.verify_files(assets[BUILD.ARCHIVE], manifest), {name: self.files[name] for name in BUILD.REQUIRED})
        with self.assertRaises(ValueError):
            BUILD.build_installer(self.files, "main")

    def test_reproducible_archive_and_pinned_launcher(self):
        self.assertEqual(self.assets, BUILD.build(dict(reversed(list(self.files.items()))), self.release_bytes))
        namespace = {"__name__": "imported_release_launcher"}
        exec(compile(self.assets[BUILD.LAUNCHER], "release-launcher", "exec"), namespace)
        self.assertEqual(namespace["EXPECTED_RELEASE"], self.identity)
        manifest = BOOT.verify_manifest(self.assets[BUILD.MANIFEST], self.identity)
        self.assertEqual(BOOT.verify_files(self.assets[BUILD.ARCHIVE], manifest), {name: self.files[name] for name in BUILD.REQUIRED})

    def test_level_nine_bundle_ignores_runtime_default_level_six(self):
        real_gzip_file = BUILD.gzip.GzipFile
        requested_levels = []

        def runtime_default_six(*args, compresslevel=6, **kwargs):
            requested_levels.append(compresslevel)
            return real_gzip_file(*args, compresslevel=compresslevel, **kwargs)

        with mock.patch.object(BUILD.gzip, "GzipFile", side_effect=runtime_default_six):
            assets = BUILD.build(self.files, self.release_bytes)

        self.assertEqual(requested_levels, [9])
        self.assertEqual(assets, self.assets)
        archive = assets[BUILD.ARCHIVE]
        self.assertEqual(archive[:2], b"\x1f\x8b")
        self.assertEqual(archive[8], 2)

        manifest = BOOT.verify_manifest(assets[BUILD.MANIFEST], self.identity)
        self.assertEqual(manifest["archiveBytes"], len(archive))
        self.assertEqual(manifest["archiveSha256"], BUILD.sha(archive))
        self.assertEqual(BOOT.verify_files(archive, manifest), {name: self.files[name] for name in BUILD.REQUIRED})

        namespace = {"__name__": "imported_release_launcher"}
        exec(compile(assets[BUILD.LAUNCHER], "release-launcher", "exec"), namespace)
        self.assertEqual(namespace["EXPECTED_RELEASE"], self.identity)

    def test_private_notes_credentials_tests_and_unrelated_files_are_never_packaged(self):
        files = {**self.files, "HANDOFF.md": b"private", "AGENTS.md": b"private", ".env": b"secret", "scripts/test_orbis_host.py": b"test", ".orbis-private/orbis-secret.py": b"secret", "screenshots/private.png": b"pixels"}
        self.assertEqual(self.assets, BUILD.build(files, self.release_bytes))

    def test_verified_real_package_can_import_every_installer_entry_point(self):
        root = Path(__file__).resolve().parent.parent
        files = {str(path.relative_to(root)): path.read_bytes() for path in (root / "scripts").iterdir() if BUILD.ALLOWED.fullmatch(str(path.relative_to(root)))}
        unit = "packaging/systemd/orbis-host.service"
        files[unit] = (root / unit).read_bytes()
        assets = BUILD.build(files, self.release_bytes)
        manifest = json.loads(assets[BUILD.MANIFEST])
        verified = BOOT.verify_files(assets[BUILD.ARCHIVE], manifest)
        self.assertEqual(set(verified), set(BUILD.sources(files)))
        self.assertIn("scripts/orbis-proxy-identity.py", verified)
        self.assertIn("scripts/orbis-host-maintenance-responder.mjs", verified)
        self.assertIn("scripts/orbis-install-prerequisites.py",BUILD.REQUIRED & BOOT.REQUIRED)
        self.assertEqual(verified["scripts/orbis-install-prerequisites.py"],files["scripts/orbis-install-prerequisites.py"])
        with tempfile.TemporaryDirectory() as folder:
            for name, data in verified.items():
                destination = Path(folder) / name
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_bytes(data)
            entry = Path(folder) / "scripts/orbis-install.py"
            spec = importlib.util.spec_from_file_location("packaged_guided_installer", entry)
            guided = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(guided)
            for name in ("install-orbis.py", "orbis-install-prerequisites.py", "orbis-install-new.py", "orbis-host-service-enable.py"):
                with self.subTest(name=name):
                    module = guided.load(name, "packaged_" + name)
                    self.assertEqual(Path(module.__file__).parent, entry.parent)

    def test_rejects_altered_manifest_and_wrong_release_identity(self):
        with self.assertRaisesRegex(ValueError, "match this release"):
            BOOT.verify_manifest(self.assets[BUILD.MANIFEST] + b" ", self.identity)
        for key in ["tag", "commit", "schema", "archive"]:
            value = copy.deepcopy(self.manifest)
            value[key] = "different"
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.validate_manifest_value(value)

    def test_rejects_unsafe_file_lists_and_excess_sizes(self):
        for name in ["../outside.py", "/scripts/orbis-install.py", "scripts/../orbis-install.py", "scripts/AGENTS.md", "scripts/orbis-install.py/extra"]:
            value = copy.deepcopy(self.manifest)
            value["files"][name] = {"size": 1, "sha256": "0" * 64}
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.validate_manifest_value(value)
        for size in [True, -1, 1024 * 1024 + 1, "10"]:
            value = copy.deepcopy(self.manifest)
            value["files"]["scripts/orbis-install.py"]["size"] = size
            with self.subTest(size=size), self.assertRaises(ValueError):
                self.validate_manifest_value(value)

    def test_rejects_corrupt_archives_and_incorrect_per_file_hashes(self):
        with self.assertRaisesRegex(ValueError, "archive does not match"):
            BOOT.verify_files(self.assets[BUILD.ARCHIVE] + b"x", self.manifest)
        value = copy.deepcopy(self.manifest)
        value["files"]["scripts/orbis-install.py"]["sha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "file hash"):
            BOOT.verify_files(self.assets[BUILD.ARCHIVE], value)

    def test_rejects_symlinks_hardlinks_directories_and_path_traversal_before_extraction(self):
        for kind in [tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.DIRTYPE]:
            entry = tarfile.TarInfo("scripts/orbis-install.py")
            entry.type = kind
            entry.linkname = "/etc/owned-test-target"
            data, manifest = self.tar([(entry, None)])
            with self.subTest(kind=kind), self.assertRaisesRegex(ValueError, "unsafe entry"):
                BOOT.verify_files(data, manifest)
        entry = tarfile.TarInfo("../outside.py")
        data, manifest = self.tar([(entry, b"")])
        with self.assertRaisesRegex(ValueError, "unsafe entry"):
            BOOT.verify_files(data, manifest)

    def test_rejects_duplicate_missing_and_size_changed_entries(self):
        name = "scripts/orbis-install.py"
        data = self.files[name]
        entry = tarfile.TarInfo(name)
        entry.size = len(data)
        archive, manifest = self.tar([(entry, data), (entry, data)])
        with self.assertRaisesRegex(ValueError, "unsafe entry"):
            BOOT.verify_files(archive, manifest)
        archive, manifest = self.tar([(entry, data)])
        with self.assertRaisesRegex(ValueError, "missing required"):
            BOOT.verify_files(archive, manifest)
        entry.size = 1
        archive, manifest = self.tar([(entry, b"x")])
        with self.assertRaisesRegex(ValueError, "file size"):
            BOOT.verify_files(archive, manifest)

    def test_builder_requires_real_installer_sources_and_valid_image_identity(self):
        files = {name: data for name, data in self.files.items() if name != "scripts/orbis-install.py"}
        with self.assertRaises(ValueError):
            BUILD.build(files, self.release_bytes)
        for key in ["commit", "tag", "image", "digest", "installationProtocol"]:
            release = {**self.release, key: "bad"}
            with self.subTest(key=key), self.assertRaises(ValueError):
                BUILD.build(self.files, json.dumps(release).encode())

    def test_git_symlink_and_uncommitted_inputs_cannot_enter_release_bundle(self):
        with mock.patch.object(BUILD.subprocess, "check_output", return_value=b"120000 blob " + b"a" * 40 + b"\tscripts/orbis-install.py\0"):
            with self.assertRaisesRegex(ValueError, "committed regular"):
                BUILD.committed_files(Path.cwd(), "a" * 40)
        with self.assertRaisesRegex(ValueError, "full release commit"):
            BUILD.committed_files(Path.cwd(), "main")

    def test_downloader_refuses_https_downgrades_and_oversize_responses(self):
        response = mock.MagicMock()
        response.__enter__.return_value = response
        response.geturl.return_value = "http://example.invalid/installer"
        with mock.patch.object(BOOT, "urlopen", return_value=response), self.assertRaisesRegex(ValueError, "HTTPS"):
            BOOT.fetch("https://github.com/owned-test", 10)
        response.geturl.return_value = "https://release-assets.githubusercontent.com/owned-test"
        response.read.return_value = b"x" * 11
        with mock.patch.object(BOOT, "urlopen", return_value=response), self.assertRaisesRegex(ValueError, "size limit"):
            BOOT.fetch("https://github.com/owned-test", 10)

    def test_downloaded_bytes_are_not_executed_when_the_manifest_identity_is_wrong(self):
        identity = {**self.identity, "manifestSha256": "0" * 64}
        with mock.patch.object(BOOT, "EXPECTED_RELEASE", identity), mock.patch.object(BOOT.sys, "platform", "linux"), mock.patch.object(BOOT.os, "geteuid", return_value=0), mock.patch.object(BOOT.sys, "argv", ["install-orbis.py"]), mock.patch.object(BOOT, "fetch", return_value=self.assets[BUILD.MANIFEST]), mock.patch.object(BOOT, "private_directory") as create, mock.patch.object(BOOT.os, "execv") as execute:
            with self.assertRaises(ValueError):
                BOOT.main()
            create.assert_not_called()
            execute.assert_not_called()



class ChannelLauncherTests(unittest.TestCase):
    def setUp(self):
        self.record = {"tag": "v0.1.0-beta.127", "commit": "a" * 40, "launcherSha256": "b" * 64}
        self.catalog = {"schema": "orbis.installer-channels.v1", "channels": {"stable": None, "nightly": self.record}}

    def continue_held(self, arguments):
        self.assertEqual(arguments[1:3], ["-I", "-B"])
        self.assertTrue(arguments[3].startswith("/proc/self/fd/"))
        self.assertEqual(arguments[4], "--continue-verified-installer")
        directory = Path(arguments[5])
        launcher = directory / BOOT.SOURCE_LAUNCHER
        continuation = arguments[5:]
        remaining = arguments[8:]
        reusable = bool(remaining and remaining[0].startswith(BOOT.SELECTION_LOCK_ARGUMENT + "="))
        with contextlib.ExitStack() as resources:
            held = resources.enter_context(launcher.open("rb"))
            if reusable:
                lock = resources.enter_context(BOOT._directory_descriptor(directory.parent))
                os.set_inheritable(lock, True)
                remaining = remaining[1:]
                continuation = [*arguments[5:8], f"{BOOT.SELECTION_LOCK_ARGUMENT}={lock}", *remaining]
            with (mock.patch.object(BOOT, "__file__", f"/proc/self/fd/{held.fileno()}"),
                  mock.patch.object(BOOT, "private_directory", return_value=directory),
                  mock.patch.object(BOOT, "fetch", side_effect=AssertionError("reselected installer")),
                  mock.patch.dict(BOOT.os.environ),
                  mock.patch.object(BOOT, "_exec_guided") as guided):
                receipt_path = directory / BOOT.SOURCE_EXECUTION
                expected = {
                    "schema": "orbis.installer-source-execution.v1",
                    "selectionSha256": arguments[6], "channel": arguments[7],
                    "launcherSha256": BUILD.sha(launcher.read_bytes()),
                }
                if reusable:
                    pending = directory / ("." + BOOT.SOURCE_EXECUTION + ".pending")
                    pending.write_bytes(BOOT._receipt_bytes(expected)[:20])
                    pending.chmod(0o600)
                BOOT._continue_verified_installer(continuation)
                guided.assert_called_once_with(directory, arguments[7], remaining, arguments[6])
                self.assertEqual(held.tell(), 0)
                self.assertFalse(os.get_inheritable(held.fileno()))
                self.assertEqual(json.loads(receipt_path.read_bytes()), expected)
                if reusable:
                    self.assertFalse(pending.exists())
                    receipt = receipt_path.stat()
                    BOOT._continue_verified_installer(continuation)
                    self.assertEqual(guided.call_count, 2)
                    self.assertEqual(BOOT._identity(receipt_path.stat()), BOOT._identity(receipt))
                    sibling = directory / "scripts/orbis-install-ui.py"
                    original = sibling.read_bytes()
                    sibling.write_bytes(b"!" + original[1:])
                    with self.assertRaisesRegex(ValueError, "Installer source differs"):
                        BOOT._continue_verified_installer(continuation)
                    sibling.write_bytes(original)
                    receipt_path.write_bytes(b"X" + BOOT._receipt_bytes(expected)[1:])
                    with self.assertRaisesRegex(ValueError, "Retained installer execution"):
                        BOOT._continue_verified_installer(continuation)
                    self.assertEqual(guided.call_count, 2)
                else:
                    with self.assertRaises(FileExistsError):
                        BOOT._continue_verified_installer(continuation)
                    self.assertEqual(guided.call_count, 1)
        return directory

    def test_explicit_unavailable_stable_never_selects_nightly_and_unattended_needs_channel(self):
        with self.assertRaisesRegex(ValueError, "Stable is not available"):
            BOOT.select_channel(self.catalog, "stable")
        with self.assertRaisesRegex(ValueError, "--channel"):
            BOOT.select_channel(self.catalog)
        prompt = mock.Mock(return_value="2")
        self.assertEqual(BOOT.select_channel(self.catalog, ask=prompt), ("nightly", self.record, True))
        self.assertIn("not available yet", prompt.call_args.args[0])
        self.assertIn("does not enable automatic updates", prompt.call_args.args[0])
        self.assertIn("regressions", prompt.call_args.args[0])

    def test_catalog_rejects_unknown_or_mismatched_identity_and_allows_stable_on_nightly(self):
        stable = {**self.record, "tag": "v1.0.0"}
        catalog = {**self.catalog, "channels": {"stable": stable, "nightly": stable}}
        self.assertEqual(BOOT.select_channel(catalog, "nightly")[0], "nightly")
        for record in [{**self.record, "extra": True}, {**self.record, "tag": "v01.0.0"}, {**self.record, "commit": "main"}, {**self.record, "launcherSha256": "short"}]:
            with self.subTest(record=record), self.assertRaises(ValueError):
                BOOT.select_channel({**self.catalog, "channels": {"stable": None, "nightly": record}}, "nightly")
        with self.assertRaises(ValueError):
            BOOT.select_channel({**self.catalog, "channels": {"stable": self.record, "nightly": self.record}}, "stable")

    def test_latest_is_fetched_once_then_exact_hashed_identity_is_execed_with_selected_policy(self):
        identity = {"tag": self.record["tag"], "commit": self.record["commit"], "manifestSha256": "c" * 64}
        data = BUILD.release_launcher(Path(BOOT.__file__).read_bytes(), identity)
        record = {**self.record, "launcherSha256": BUILD.sha(data)}
        current = {**self.catalog, "channels": {"stable": None, "nightly": record}}
        def exec_launcher(_python, args):
            self.assertEqual(args[1:3], ['-I', '-B'])
            descriptor = int(args[3].removeprefix('/proc/self/fd/'))
            self.assertTrue(os.get_inheritable(descriptor))
            self.assertEqual(os.pread(descriptor, len(data) + 1, 0), data)
            self.assertEqual(os.fstat(descriptor).st_nlink, 0)
            raise SystemExit(0)
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(BOOT, "EXPECTED_RELEASE", None), mock.patch.object(BOOT, "CHANNEL_CATALOG", self.catalog), mock.patch.object(BOOT.sys, "platform", "linux"), mock.patch.object(BOOT.os, "geteuid", return_value=0), mock.patch.object(BOOT.sys, "argv", ["install", "--channel", "nightly", "--yes", "--accept-nightly", "--root", "/opt/orbis/server"]), mock.patch.object(BOOT, "fetch", side_effect=[json.dumps(current).encode(), data]) as fetch, mock.patch.object(BOOT, "private_directory", return_value=Path(folder)), mock.patch.object(BOOT.os, "execv", side_effect=exec_launcher) as execute:
            with self.assertRaises(SystemExit): BOOT.main()
            self.assertEqual(fetch.call_count, 2)
            self.assertEqual(fetch.call_args_list[0].args[0], BOOT.CHANNEL_METADATA_URL)
            self.assertEqual(fetch.call_args_list[1].args[0], "https://github.com/twentylines/orbis/releases/download/" + record["tag"] + "/install-orbis.py")
            args = execute.call_args.args[1]
            self.assertEqual(args[args.index("--channel") + 1], "nightly")
            self.assertEqual(list(Path(folder).iterdir()), [])

    def test_published_head_installer_fetches_the_release_manifest_separately(self):
        release = {"schema": "orbis.release.v1", "image": "ghcr.io/twentylines/orbis", "tag": self.record["tag"], "commit": self.record["commit"], "digest": "sha256:" + "b" * 64, "installationProtocol": "orbis.installation-state.v1", "runtipiCompatibility": "4.10.1"}
        release_bytes = json.dumps(release).encode()
        installer_commit = "c" * 40
        files = {name: b"# bounded test source\n" for name in BUILD.REQUIRED}
        files["scripts/install-orbis.py"] = Path(BOOT.__file__).read_bytes()
        assets = BUILD.build_installer(files, installer_commit)
        identity = {"commit": installer_commit, "manifestSha256": BUILD.sha(assets[BUILD.MANIFEST])}
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(BOOT, "OWNER", FIXTURE_OWNER), mock.patch.object(BOOT, "EXPECTED_RELEASE", None), mock.patch.object(BOOT, "INSTALLER", identity), mock.patch.object(BOOT.sys, "platform", "linux"), mock.patch.object(BOOT.os, "geteuid", return_value=0), mock.patch.object(BOOT.sys, "argv", ["install", "--channel", "nightly", "--yes", "--accept-nightly"]), mock.patch.object(BOOT, "fetch", side_effect=[json.dumps(self.catalog).encode(), release_bytes, assets[BUILD.MANIFEST], assets[BUILD.ARCHIVE]]) as fetch, mock.patch.object(BOOT, "private_directory", return_value=Path(folder)), mock.patch.object(BOOT.os, "execv") as execute:
            with contextlib.redirect_stdout(io.StringIO()): BOOT.main()
            args = execute.call_args.args[1]
            self.assertEqual(fetch.call_count, 4)
            self.assertEqual(fetch.call_args_list[2].args[0], BOOT.INSTALLER_BASE_URL + installer_commit + "/" + BUILD.MANIFEST)
            self.assertEqual(fetch.call_args_list[3].args[0], BOOT.INSTALLER_BASE_URL + installer_commit + "/" + BUILD.ARCHIVE)
            directory = self.continue_held(args)
            self.assertEqual((directory / "scripts/orbis-install.py").read_bytes(), files["scripts/orbis-install.py"])
            self.assertEqual(args[7], "nightly")
            self.assertIn("--accept-nightly", args)
            self.assertEqual((directory / "release-manifest.json").read_bytes(), release_bytes)

    def test_signed_targets_handoff_to_the_exact_channel_launcher_and_require_proof_before_execution(self):
        tag = "v0.9.14-beta.1"
        identity = {"tag": tag, "commit": "a" * 40, "manifestSha256": "c" * 64}
        launcher = BUILD.release_launcher(Path(BOOT.__file__).read_bytes(), identity)
        record = {"tag": tag, "commit": identity["commit"], "launcherSha256": BUILD.sha(launcher)}
        catalog = {**self.catalog, "channels": {"stable": None, "nightly": record}}
        for current, required in (("v0.9.13", False), (tag, True), ("v0.9.14-beta.2", True), ("v0.9.14-beta.4", True),
                                  ("v0.9.14-rc.1", True), ("v0.9.14", True), ("v0.9.15", True)):
            with self.subTest(current=current):
                self.assertIs(BOOT.requires_release_publisher(current), required)
        with tempfile.TemporaryDirectory() as folder:
            parent = Path(folder)
            remaining = ["--yes", "--accept-nightly"]
            with (mock.patch.object(BOOT, "EXPECTED_RELEASE", None),
                  mock.patch.object(BOOT, "INSTALLER", {"commit": "b" * 40, "manifestSha256": "d" * 64}),
                  mock.patch.object(BOOT, "fetch", side_effect=[json.dumps(catalog).encode(), launcher]) as fetch,
                  mock.patch.object(BOOT, "private_directory", return_value=parent),
                  mock.patch.object(BOOT, "_exec_channel_launcher") as execute):
                BOOT.run_published_installer(SimpleNamespace(channel="nightly", work_dir=parent), remaining)
                execute.assert_called_once_with(parent, launcher, "nightly", remaining)
                self.assertEqual(fetch.call_count, 2)
                self.assertTrue(fetch.call_args.args[0].endswith(f"/{tag}/install-orbis.py"))
            with (mock.patch.object(BOOT, "_verify_installer_publisher", side_effect=ValueError("missing proof")),
                  mock.patch.object(BOOT, "_exec_verified_installer") as execute):
                with self.assertRaisesRegex(ValueError, "missing proof"):
                    BOOT._stage_and_run_installer(parent, "fresh-", mode="release", identity=identity,
                        channel="nightly", release=b"manifest", manifest=b"installer manifest", archive=b"archive",
                        files={}, remaining=remaining)
                execute.assert_not_called()
                self.assertEqual(list(parent.iterdir()), [])

    def test_exact_release_launcher_hands_selected_nightly_to_guided_stable_artifact(self):
        release = {"schema": "orbis.release.v1", "image": "ghcr.io/twentylines/orbis", "tag": "v1.0.0", "commit": "a" * 40, "digest": "sha256:" + "b" * 64, "installationProtocol": "orbis.installation-state.v1", "runtipiCompatibility": "4.10.1"}
        release_bytes = json.dumps(release).encode()
        files = {name: b"# bounded test source\n" for name in BUILD.REQUIRED}
        files["scripts/install-orbis.py"] = Path(BOOT.__file__).read_bytes()
        assets = BUILD.build(files, release_bytes)
        identity = {"tag": release["tag"], "commit": release["commit"], "manifestSha256": BUILD.sha(assets[BUILD.MANIFEST])}
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(BOOT, "OWNER", FIXTURE_OWNER), mock.patch.object(BOOT, "EXPECTED_RELEASE", identity), mock.patch.object(BOOT.sys, "platform", "linux"), mock.patch.object(BOOT.os, "geteuid", return_value=0), mock.patch.object(BOOT.sys, "argv", ["install", "--channel", "nightly", "--yes", "--accept-nightly"]), mock.patch.object(BOOT, "fetch", side_effect=[assets[BUILD.MANIFEST], release_bytes, assets[BUILD.ARCHIVE]]) as fetch, mock.patch.object(BOOT, "private_directory", return_value=Path(folder)), mock.patch.object(BOOT, "_verify_installer_publisher") as publisher, mock.patch.object(BOOT.os, "execv") as execute:
            with contextlib.redirect_stdout(io.StringIO()): BOOT.main()
            args = execute.call_args.args[1]
            self.assertEqual(fetch.call_count, 3)
            publisher.assert_called_once()
            self.assertEqual(publisher.call_args.args[1], identity)
            directory = self.continue_held(args)
            self.assertEqual(args[7], "nightly")
            self.assertIn("--accept-nightly", args)
            self.assertEqual(json.loads((directory / "release-manifest.json").read_bytes()), release)

    def test_continuation_refuses_same_bytes_foreign_inode_and_changed_selection(self):
        release = {"schema": "orbis.release.v1", "image": "ghcr.io/twentylines/orbis",
                   "tag": "v1.0.0", "commit": "a" * 40, "digest": "sha256:" + "b" * 64,
                   "installationProtocol": "orbis.installation-state.v1", "runtipiCompatibility": "4.10.1"}
        core = json.dumps(release).encode()
        files = {name: b"# bounded test source\n" for name in BUILD.REQUIRED}
        files["scripts/install-orbis.py"] = Path(BOOT.__file__).read_bytes()
        assets = BUILD.build(files, core)
        identity = {"tag": release["tag"], "commit": release["commit"],
                    "manifestSha256": BUILD.sha(assets[BUILD.MANIFEST])}
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder).resolve()
            selection = BOOT.stage_verified_installer(
                directory, mode="release", identity=identity, channel="stable", release=core,
                manifest=assets[BUILD.MANIFEST], archive=assets[BUILD.ARCHIVE], files=files)
            launcher = directory / BOOT.SOURCE_LAUNCHER
            foreign = directory / "foreign.py"
            foreign.write_bytes(launcher.read_bytes())
            with (mock.patch.object(BOOT, "OWNER", FIXTURE_OWNER),
                  mock.patch.object(BOOT, "EXPECTED_RELEASE", identity),
                  mock.patch.object(BOOT, "private_directory", return_value=directory),
                  mock.patch.object(BOOT, "_exec_guided") as guided):
                with foreign.open("rb") as held, mock.patch.object(BOOT, "__file__", f"/proc/self/fd/{held.fileno()}"):
                    with self.assertRaisesRegex(ValueError, "not executed from the held selected launcher"):
                        BOOT._continue_verified_installer([str(directory), selection, "stable"])
                with launcher.open("rb") as held, mock.patch.object(BOOT, "__file__", f"/proc/self/fd/{held.fileno()}"):
                    with self.assertRaisesRegex(ValueError, "selection identity changed"):
                        BOOT._continue_verified_installer([str(directory), selection, "nightly"])
                    (directory / "scripts/orbis-install.py").write_bytes(b"# changed guided source\n")
                    with self.assertRaisesRegex(ValueError, "differs from the verified bundle"):
                        BOOT._continue_verified_installer([str(directory), selection, "stable"])
                guided.assert_not_called()
                self.assertFalse((directory / BOOT.SOURCE_EXECUTION).exists())

    def test_legacy_template_uses_guided_flow_without_new_execution_receipt(self):
        with mock.patch.object(BOOT, "_exec_guided") as guided:
            BOOT._exec_verified_installer(Path("/installer"), "stable", ["--yes"], "a" * 64,
                {"scripts/install-orbis.py": b"INSTALLER = None\n"})
        guided.assert_called_once_with(Path("/installer"), "stable", ["--yes"])

    def test_unconfirmed_unattended_nightly_and_changed_launcher_never_create_or_exec_files(self):
        for extra, payload in [([], b"unused"), (["--accept-nightly"], b"changed")]:
            with self.subTest(extra=extra), mock.patch.object(BOOT, "EXPECTED_RELEASE", None), mock.patch.object(BOOT, "CHANNEL_CATALOG", self.catalog), mock.patch.object(BOOT.sys, "platform", "linux"), mock.patch.object(BOOT.os, "geteuid", return_value=0), mock.patch.object(BOOT.sys, "argv", ["install", "--channel", "nightly", "--yes", *extra]), mock.patch.object(BOOT, "fetch", side_effect=[json.dumps(self.catalog).encode(), payload]), mock.patch.object(BOOT, "private_directory") as create, mock.patch.object(BOOT.os, "execv") as execute:
                with self.assertRaises(ValueError): BOOT.main()
                create.assert_not_called(); execute.assert_not_called()

    def test_launcher_hash_alone_cannot_substitute_other_tag_or_ambiguous_identity(self):
        for data in [b"EXPECTED_RELEASE = {'tag': 'v2.0.0'}", b"EXPECTED_RELEASE = None\nEXPECTED_RELEASE = None", b"EXPECTED_RELEASE = dict(tag='v0.1.0-beta.127')"]:
            with self.subTest(data=data), self.assertRaises(ValueError):
                BOOT.verify_selected_launcher(data, {**self.record, "launcherSha256": BUILD.sha(data)})


if __name__ == "__main__":
    unittest.main()
