import importlib.util
import json
import io
from email.message import Message
import os
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import uuid
from contextlib import ExitStack, nullcontext, contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


SPEC = importlib.util.spec_from_file_location("orbis_host_service", Path(__file__).with_name("orbis-host-service.py"))
assert SPEC and SPEC.loader
SERVICE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SERVICE)


def manifest(tag: str, digest_character: str) -> dict[str, str]:
    return {
        "schema": "orbis.release.v1",
        "image": "ghcr.io/twentylines/orbis",
        "tag": tag,
        "commit": "a" * 40,
        "digest": "sha256:" + digest_character * 64,
        "runtipiCompatibility": "4.10.1",
    }


CURRENT = manifest("v0.1.0-beta.6", "b")
TARGET = manifest("v0.1.0-beta.7", "c")


class CaptureRetirementObservationRoutesTests(unittest.TestCase):
    point = '12345678-1234-4234-8234-123456789abc'

    def handler(self, path, body=None):
        handler = object.__new__(SERVICE.Handler)
        handler.path = path
        handler.server = mock.Mock()
        handler.connection = mock.Mock()
        handler.send_json = mock.Mock()
        encoded = json.dumps(body).encode()
        handler.rfile = io.BytesIO(encoded)
        handler.headers = Message()
        handler.headers['Content-Type'] = 'application/json'
        handler.headers['Content-Length'] = str(len(encoded))
        return handler

    def test_capability_is_read_only_and_requires_the_trusted_root_peer(self):
        path = '/v1/core-captures/restart-retirement-capability'
        for trusted in (False, True):
            with self.subTest(trusted=trusted), mock.patch.object(SERVICE, 'trusted_capture_peer', return_value=trusted), \
                    mock.patch.object(SERVICE, 'core_capture_admission') as admission:
                handler = self.handler(path)
                handler.do_GET()
                self.assertEqual(handler.send_json.call_args.args[0], 200 if trusted else 403)
                if trusted:
                    capability = handler.send_json.call_args.args[1]
                    self.assertEqual(capability['operations'], ['restart-retirement'])
                    self.assertFalse(capability['sourceWrites'])
                    self.assertFalse(capability['lifecycleAuthority'])
                admission.assert_not_called()

    def test_observation_only_accepts_one_bound_reservation_and_never_dispatches_capture(self):
        path = '/v1/core-captures/' + self.point + '/restart-retirement'
        reader = mock.Mock()
        reader.observe.return_value = {'version': 1, 'state': 'not-retired'}
        with mock.patch.object(SERVICE, 'trusted_capture_peer', return_value=True), \
                mock.patch.object(SERVICE, 'core_capture_restart_retirement', return_value=reader), \
                mock.patch.object(SERVICE, 'core_capture_admission') as admission:
            handler = self.handler(path, {'pointReservationSha256': 'a' * 64})
            handler.do_POST()
            reader.observe.assert_called_once_with(self.point, 'a' * 64)
            handler.send_json.assert_called_once_with(200, reader.observe.return_value)
            admission.assert_not_called()
            reader.apply.assert_not_called()

    def test_untrusted_extra_fields_and_duplicate_headers_are_rejected_before_observation(self):
        path = '/v1/core-captures/' + self.point + '/restart-retirement'
        for fault in ('peer', 'fields', 'digest', 'duplicate-header'):
            with self.subTest(fault=fault), mock.patch.object(SERVICE, 'trusted_capture_peer', return_value=fault != 'peer'), \
                    mock.patch.object(SERVICE, 'core_capture_restart_retirement') as reader:
                body = {'pointReservationSha256': 'invalid' if fault == 'digest' else 'a' * 64}
                if fault == 'fields':body['apply'] = True
                handler = self.handler(path, body)
                if fault == 'duplicate-header':handler.headers['Content-Type'] = 'application/json'
                handler.do_POST()
                self.assertEqual(handler.send_json.call_args.args[0], 403 if fault == 'peer' else 409)
                reader.assert_not_called()


class DiscoveryRoutesTests(unittest.TestCase):
    def handler(self, path, body=None):
        handler = object.__new__(SERVICE.Handler)
        handler.path = path
        handler.server = mock.Mock()
        handler.server.service.run_capture_mutation.side_effect = lambda work: work()
        handler.send_json = mock.Mock()
        handler.body = mock.Mock(return_value=body)
        return handler

    def test_status_and_interface_routes_are_read_only(self):
        for path, method in [("/v1/discovery/status", "policy_status"), ("/v1/discovery/interfaces", "inventory")]:
            handler = self.handler(path)
            getattr(handler.server.service.discovery, method).return_value = {"available": False}
            handler.do_GET()
            handler.send_json.assert_called_once_with(200, {"available": False})
            handler.server.service.discovery.advertise.assert_not_called()

    def test_advertisement_requires_exact_nonsecret_fields_and_disable_is_explicit(self):
        fields = {"interface": "eth0", "origin": "https://source.example", "address": "192.168.50.10", "leaseSeconds": 120}
        handler = self.handler("/v1/discovery/advertise", fields)
        handler.do_POST()
        handler.server.service.discovery.configure.assert_called_once_with("eth0", "https://source.example", "192.168.50.10")
        handler = self.handler("/v1/discovery/advertise", {**fields, "pairingCode": "fixture-only"})
        handler.do_POST()
        handler.server.service.discovery.advertise.assert_not_called()
        self.assertFalse(handler.send_json.call_args.args[1]["available"])
        handler = self.handler("/v1/discovery/disable", {})
        handler.do_POST()
        handler.server.service.discovery.set_policy.assert_called_once_with(False)

    def test_persistent_policy_and_configuration_routes_never_take_credentials(self):
        handler = self.handler("/v1/discovery/policy", {"enabled": False})
        handler.do_POST()
        handler.server.service.discovery.set_policy.assert_called_once_with(False, None)
        handler = self.handler("/v1/discovery/configure", {"interface": "eth0", "origin": "https://source.example", "address": "192.168.50.10"})
        handler.do_POST()
        handler.server.service.discovery.configure.assert_called_once()
        handler = self.handler("/v1/discovery/policy", {"enabled": True, "password": "fixture"})
        handler.do_POST()
        handler.server.service.discovery.set_policy.assert_not_called()

    def test_address_hint_configuration_is_private_bounded_fields_only(self):
        handler = self.handler("/v1/discovery/configure-address", {"interface": "eth0", "port": 8080})
        handler.do_POST()
        handler.server.service.discovery.configure_address.assert_called_once_with("eth0", 8080)
        for extra in [{"address": "8.8.8.8"}, {"origin": "http://public.example"}, {"password": "fixture"}, {"enabled": True}]:
            handler = self.handler("/v1/discovery/configure-address", {"interface": "eth0", "port": 8080, **extra})
            handler.do_POST()
            handler.server.service.discovery.configure_address.assert_not_called()
            self.assertFalse(handler.send_json.call_args.args[1]["available"])


class PlanReviewTimeTests(unittest.TestCase):
    def test_review_window_includes_its_boundaries_and_rejects_invalid_timestamps(self):
        with mock.patch.object(SERVICE.time, "time", return_value=900):
            for timestamp in (0, 450, 900):
                with self.subTest(timestamp=timestamp):
                    self.assertTrue(SERVICE.plan_is_current(timestamp, 900))
            for timestamp in (-0.01, 900.01, True, False, None, "900", float("nan"), float("inf"), -float("inf"), 10 ** 1000):
                with self.subTest(timestamp=timestamp):
                    self.assertFalse(SERVICE.plan_is_current(timestamp, 900))


class InstalledManifestTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        base = Path(self.temp.name).resolve()
        self.root, self.snapshots, self.state = (base / name for name in ("install", "snapshots", "state"))
        for directory in (self.root, self.snapshots, self.state):
            directory.mkdir(mode=0o700)
        for name, content in {
            "docker-compose.yml": "fixture\n",
            ".env": "TIPI_VERSION=4.10.1\n",
            "VERSION": "4.10.1\n",
            "orbis-compose.yml": SERVICE.HOST.STAGE.staged_content(CURRENT),
        }.items():
            (self.root / name).write_text(content)
        self.compose = mock.patch.object(SERVICE.PLAN, "plan", return_value={})
        self.compose.start()
        self.addCleanup(self.compose.stop)
        self.saved = SERVICE.HOST.installation_fingerprint(self.root, CURRENT, "test-daemon")
        SERVICE.HOST.write_state(self.root, self.saved)
        self.service = SERVICE.HostService(self.root, "test-daemon", self.snapshots, self.state)
        self.metadata = {
            "labels": {
                "org.opencontainers.image.source": "https://github.com/twentylines/orbis",
                "org.opencontainers.image.version": CURRENT["tag"],
                "org.opencontainers.image.revision": CURRENT["commit"],
            },
            "digests": [f"{CURRENT['image']}@{CURRENT['digest']}"],
        }

    def test_host_socket_override_is_part_of_the_enrollment_identity(self):
        override = self.root / "orbis-host-compose.yml"
        override.write_text('{"services":{"runtipi":{"environment":{"ORBIS_HOST_SOCKET":"/run/orbis/host.sock"}}}}')
        self.assertFalse(SERVICE.enrollment_matches(self.root, "test-daemon", self.saved))
        saved = SERVICE.HOST.installation_fingerprint(self.root, CURRENT, "test-daemon")
        self.assertTrue(SERVICE.enrollment_matches(self.root, "test-daemon", saved))
        override.write_text("operator changed the socket mount")
        self.assertFalse(SERVICE.enrollment_matches(self.root, "test-daemon", saved))

    def inspect_result(self):
        return mock.Mock(returncode=0, stdout=json.dumps(self.metadata))

    def test_archived_installed_release_uses_its_local_digest_and_original_build_identity(self):
        with mock.patch.object(SERVICE.HOST, "docker", return_value=self.inspect_result()) as docker, mock.patch.object(
            SERVICE.CHECK, "check", side_effect=AssertionError("installed identity must not require remote assets")
        ):
            self.assertEqual(self.service.current_manifest(), CURRENT)
        self.assertEqual(docker.call_args.args[0], "test-daemon")
        self.assertEqual(docker.call_args.args[1][-1], f"{CURRENT['image']}@{CURRENT['digest']}")
        self.assertEqual(docker.call_args.args[2], self.root)

    def enroll_412(self):
        current = {**CURRENT, "runtipiCompatibility": "4.12.0",
                   "installationProtocol": "orbis.installation-state.v1"}
        self.metadata["labels"].update({
            "io.orbis.runtipi-compatibility": current["runtipiCompatibility"],
            "io.orbis.installation-protocol": current["installationProtocol"],
        })
        (self.root / "VERSION").write_text("4.12.0\n")
        (self.root / ".env").write_text("TIPI_VERSION=4.12.0\n")
        (self.root / "orbis-compose.yml").write_text(SERVICE.HOST.STAGE.staged_content(current))
        self.saved = SERVICE.HOST.installation_fingerprint(self.root, current, "test-daemon")
        SERVICE.HOST.write_state(self.root, self.saved)
        return current

    def test_installed_412_keeps_the_digest_bound_image_protocol_without_remote_assets(self):
        current = self.enroll_412()
        with mock.patch.object(SERVICE.HOST, "docker", return_value=self.inspect_result()), mock.patch.object(
            SERVICE.CHECK, "check", side_effect=AssertionError("installed identity must not require remote assets")
        ):
            self.assertEqual(self.service.current_manifest(), current)

    def test_installed_412_rejects_missing_or_mismatched_image_labels(self):
        label_faults = (
            ("io.orbis.runtipi-compatibility", None),
            ("io.orbis.runtipi-compatibility", "4.10.1"),
            ("io.orbis.installation-protocol", None),
            ("io.orbis.installation-protocol", "unknown-protocol"),
        )
        for label, value in label_faults:
            with self.subTest(label=label, value=value):
                self.enroll_412()
                if value is None:
                    del self.metadata["labels"][label]
                else:
                    self.metadata["labels"][label] = value
                with mock.patch.object(SERVICE.HOST, "docker", return_value=self.inspect_result()):
                    with self.assertRaises(ValueError):
                        self.service.current_manifest()

    def test_target_release_still_requires_independent_verification(self):
        with mock.patch.object(SERVICE.HOST, "docker", return_value=self.inspect_result()), mock.patch.object(
            SERVICE, "manifest_for_tag", side_effect=ValueError("target release is not verified")
        ) as target:
            with self.assertRaisesRegex(ValueError, "target release is not verified"):
                self.service.plan(TARGET["tag"])
        target.assert_called_once_with(TARGET["tag"])
        self.assertEqual(list(self.state.iterdir()), [])

    def test_foreign_missing_or_changed_image_identity_is_rejected(self):
        mutations = [
            lambda value: value["labels"].update({"org.opencontainers.image.source": "https://github.com/example/orbis"}),
            lambda value: value["labels"].update({"org.opencontainers.image.version": TARGET["tag"]}),
            lambda value: value["labels"].update({"org.opencontainers.image.revision": "not-a-commit"}),
            lambda value: value["labels"].update({"org.opencontainers.image.revision": "d" * 40}),
            lambda value: value.update(digests=[]),
            lambda value: value.update(digests=[f"{TARGET['image']}@{TARGET['digest']}"]),
            lambda value: value.update(labels=None),
            lambda value: value.update(digests=None),
        ]
        for change in mutations:
            with self.subTest(change=change):
                metadata = json.loads(json.dumps(self.metadata))
                change(metadata)
                with mock.patch.object(SERVICE.HOST, "docker", return_value=mock.Mock(returncode=0, stdout=json.dumps(metadata))):
                    with self.assertRaises(ValueError):
                        self.service.current_manifest()

    def test_changed_enrollment_or_configuration_is_rejected_before_image_inspection(self):
        for name in ("docker-compose.yml", ".env", "orbis-compose.yml"):
            with self.subTest(name=name):
                file = self.root / name
                original = file.read_text()
                file.write_text(original + "changed\n")
                try:
                    with mock.patch.object(SERVICE.HOST, "docker") as docker:
                        with self.assertRaisesRegex(ValueError, "not enrolled"):
                            self.service.current_manifest()
                        docker.assert_not_called()
                finally:
                    file.write_text(original)

    def test_missing_image_and_malformed_metadata_fail_without_relaying_docker_output(self):
        for result in (
            mock.Mock(returncode=1, stdout="SECRET_MARKER", stderr="SECRET_MARKER"),
            mock.Mock(returncode=0, stdout="SECRET_MARKER"),
            mock.Mock(returncode=0, stdout="[]"),
        ):
            with self.subTest(result=result):
                with mock.patch.object(SERVICE.HOST, "docker", return_value=result):
                    with self.assertRaises((ValueError, RuntimeError)) as caught:
                        self.service.current_manifest()
                    self.assertNotIn("SECRET_MARKER", str(caught.exception))


class HostServiceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        base = Path(self.temp.name).resolve()
        self.root = base / "install"
        self.snapshots = base / "snapshots"
        self.state = base / "state"
        for directory in (self.root, self.snapshots, self.state):
            directory.mkdir(mode=0o700)
        for name in ("docker-compose.yml", ".env", "orbis-compose.yml"):
            (self.root / name).write_text("fixture\n")
        SERVICE.save_channel(self.root, "nightly", str(uuid.uuid4()))
        self.service = SERVICE.HostService(self.root, "test-daemon", self.snapshots, self.state)
        # These controller-transaction tests replace the process boundary;
        # the fixed systemd dispatcher is exercised by its own worker tests.
        self.worker_dispatch = mock.patch.object(self.service, '_start_update_worker',
                                                 side_effect=self.service._run_update_job)
        self.worker_dispatch.start()
        self.addCleanup(self.worker_dispatch.stop)
        self.service.core_overlay_manager = mock.Mock()
        self.service.core_overlay_manager.begin.side_effect = lambda identifier, *_: identifier
        self.current = mock.patch.object(self.service, "current_manifest", return_value=CURRENT)
        self.current.start()
        self.addCleanup(self.current.stop)
        self.target = mock.patch.object(SERVICE, "manifest_for_tag", return_value=TARGET)
        self.target.start()
        self.addCleanup(self.target.stop)
        self.plan = mock.patch.object(SERVICE.UPDATE, "update_plan", return_value={"snapshotBytes": 12345, "backupPolicy": "automatic"})
        self.plan.start()
        self.addCleanup(self.plan.stop)
        self.healthy = mock.patch.object(self.service, "require_healthy_core")
        self.healthy.start()
        self.addCleanup(self.healthy.stop)

    def test_boot_priority_is_transient_and_skips_other_roots_and_custom_limits(self):
        members = {name: [] for name in SERVICE.HOST.CORE_SERVICES}
        for i, name in enumerate(members):
            members[name].append({'Name': '/' + name, 'Id': str(i) * 64,
                'Config': {'Labels': {'com.docker.compose.project.working_dir': str(self.root) if i else '/other'}},
                'State': {'Status': 'running' if i != 3 else 'exited'}, 'HostConfig': {'CpuShares': 500 if i == 1 else 0}})
        with (mock.patch.object(SERVICE.DISCOVERY, 'local_docker', return_value=True),
              mock.patch.object(SERVICE.HOST, '_core_service_members', return_value=members),
              mock.patch.object(SERVICE.subprocess, 'run') as run):
            run.return_value.stdout = 'starting\n'
            SERVICE.prioritize_boot(self.root, 'default')
            self.assertEqual(run.call_count, 2)
            self.assertEqual(run.call_args.args[0][1:], ['set-property', '--runtime', 'docker-' + '2'*64 + '.scope',
                                                        'StartupCPUWeight=500', 'StartupIOWeight=500'])
            run.return_value.stdout = 'running\n'
            SERVICE.prioritize_boot(self.root, 'default')
            self.assertEqual(run.call_count, 3)

    def test_private_access_setup_installs_then_joins_without_holding_transaction_lock(self):
        service = self.service
        installer = mock.Mock()
        def join(progress):
            self.assertFalse(service.lock.locked())
            progress('sign-in', url='https://login.tailscale.com/a/test')
            self.assertEqual(service.start_tailnet_setup()['phase'], 'sign-in')

        with (mock.patch.object(service, 'require_package_ready'),
              mock.patch.object(service, 'require_core_overlay_clear'),
              mock.patch.object(SERVICE, 'load_script', return_value=installer),
              mock.patch.object(SERVICE.DISCOVERY, 'local_docker', return_value=True),
              mock.patch.object(SERVICE.DISCOVERY, 'tailscale_status',
                                side_effect=[{'state': 'not-installed'}, {'state': 'needs-login'}]),
              mock.patch.object(SERVICE.DISCOVERY, 'dashboard_join_tailnet', side_effect=join) as login,
              mock.patch.object(SERVICE.DISCOVERY, 'tailscale_guided_setup',
                                return_value={'dashboardUrl': 'https://server.test'}) as configure):
            service._setup_tailnet()
            installer.install_tailscale.assert_called_once_with(service.context)
            login.assert_called_once()
            self.assertTrue(configure.call_args.kwargs['requested'])
            self.assertEqual(service.tailnet_setup, {'phase': 'ready'})

    def test_approved_private_setup_retries_on_same_node_only(self):
        service = self.service
        pending = {'state': 'connected', 'dashboard': 'not-configured'}
        with (mock.patch.object(service, 'require_package_ready'),
              mock.patch.object(service, 'require_core_overlay_clear'),
              mock.patch.object(SERVICE.DISCOVERY, 'local_docker', return_value=True),
              mock.patch.object(SERVICE.DISCOVERY, 'tailscale_status', return_value=pending),
              mock.patch.object(SERVICE.time, 'sleep'),
              mock.patch.object(SERVICE.DISCOVERY, 'native_node_identity', side_effect=['first','first','first','other']),
              mock.patch.object(SERVICE.DISCOVERY, 'tailscale_guided_setup',
                                side_effect=[pending, {'dashboardUrl':'https://example.test'},pending]) as setup):
            service._setup_tailnet()
            self.assertEqual(service.tailnet_setup, {'phase':'ready'})
            self.assertEqual(setup.call_count, 2)
            service._setup_tailnet()
            self.assertEqual(setup.call_count, 3)
            self.assertEqual(service.tailnet_setup, {'phase':'retry'})

    def test_private_access_setup_clears_sign_in_on_host_interlock(self):
        self.service.tailnet_setup = {'phase': 'sign-in', 'url': 'https://login.tailscale.com/a/test'}
        with (mock.patch.object(self.service, 'require_package_ready', side_effect=ValueError('busy')),
              mock.patch.object(SERVICE.DISCOVERY, 'dashboard_join_tailnet') as join):
            self.service._setup_tailnet()
            join.assert_not_called()
            self.assertEqual(self.service.tailnet_setup, {'phase': 'retry'})

    def test_download_is_scoped_to_a_valid_plan_and_never_starts_an_install(self):
        plan = self.service.plan(TARGET["tag"])
        self.assertTrue(plan["canDownload"])
        started, finish = threading.Event(), threading.Event()
        def pull(context, target, root, publish):
            self.assertEqual((context, target, root), ("test-daemon", TARGET, self.root))
            publish({"currentBytes": 47})
            started.set()
            finish.wait(5)
        with mock.patch.object(SERVICE.UPDATE, "pull_verified_image", side_effect=pull) as fetch:
            with self.assertRaises(ValueError):
                self.service.download(str(uuid.uuid4()))
            self.service.download(plan["planId"])
            try:
                self.assertTrue(started.wait(2))
                self.assertEqual(self.service.download(plan["planId"]), {"state": "downloading", "download": {"currentBytes": 47}})
            finally:
                finish.set()
            for _ in range(100):
                if self.service.download(plan["planId"])["state"] == "ready":
                    break
                time.sleep(0.01)
            self.assertEqual(self.service.download(plan["planId"])["state"], "ready")
            fetch.assert_called_once()
            self.assertFalse(self.service.job_file.exists())
            self.service.core_overlay_manager.begin.assert_not_called()

    def test_administrative_observer_preserves_the_running_daemons_job(self):
        for phase in ("running", "recovering"):
            with self.subTest(phase=phase):
                SERVICE.write_private(self.service.job_file, {"state": phase, "message": "original operation"})
                before = self.service.job_file.read_bytes()
                identity = self.service.job_file.stat()
                observer = SERVICE.HostService(self.root, "test-daemon", self.snapshots, self.state, recover_interrupted_job=False)
                self.assertEqual(observer.job_file.read_bytes(), before)
                self.assertEqual(observer.job_file.stat().st_ino, identity.st_ino)
                self.assertEqual(observer.job_file.stat().st_mtime_ns, identity.st_mtime_ns)
                with self.assertRaises(ValueError):
                    observer.require_idle_core()

    def test_legacy_progress_page_drains_before_another_core_operation(self):
        previous = {'id': str(uuid.uuid4()), 'overlayId': True, 'current': {'tag': 'v0.9.13'}}
        overlay = self.service.core_overlay_manager
        overlay.settled.return_value = True
        overlay.legacy_responder_pending.return_value = True
        with self.assertRaisesRegex(ValueError, 'temporary progress page is still closing'):
            self.service.require_core_overlay_clear(previous)
        overlay.legacy_responder_pending.assert_called_once_with(previous)

        overlay.legacy_responder_pending.return_value = False
        self.service.require_core_overlay_clear(previous)
        overlay.legacy_responder_pending.reset_mock()
        self.service.require_core_overlay_clear({**previous, 'current': {'tag': 'v0.9.14'}})
        overlay.legacy_responder_pending.assert_not_called()

    def test_legacy_queue_retires_once_after_the_update_settles_and_backs_off_only_on_refusal(self):
        job = {'id': 'one', 'overlayId': 'one', 'maintenanceSettled': True}
        stop, retire = mock.Mock(), mock.Mock(side_effect=[RuntimeError('busy')] * 3 + [{'applied': True}])
        stop.wait.return_value = False
        records = [{**job, 'maintenanceSettled': False}, {**job, 'overlayCleanupRequired': True}, *[job] * 6]
        idle = mock.Mock(side_effect=[ValueError('update running'), *[None] * 5])
        recover = mock.Mock()
        healthy = mock.Mock(side_effect=[ValueError('suspended'), *[None] * 4])
        with (mock.patch.object(self.service, 'read_core_operation_record', side_effect=records),
              mock.patch.object(self.service, 'require_idle_core', idle),
              mock.patch.object(self.service, 'require_healthy_core', healthy),
              mock.patch.object(SERVICE.HOST, 'host_lock', return_value=nullcontext()),
              mock.patch.object(SERVICE, 'load_script', return_value=mock.Mock(
                  retire_legacy_queue=retire, recover_legacy_queue=recover))):
            self.service.supervise_legacy_queue(stop)
        self.assertEqual(retire.call_args_list, [mock.call(self.service.root, self.service.context)] * 4)
        self.assertEqual(recover.call_count, 5)
        self.assertEqual([call.args[0] for call in stop.wait.call_args_list], [30] * 7 + [300])
        self.assertFalse(self.service.lock.locked())

    def test_terminal_worker_retries_guarded_handoff_without_a_browser(self):
        identifier = str(uuid.uuid4())
        job = {'schema': 'orbis.host-service-job.v1', 'state': 'complete', 'worker': {},
               'id': identifier, 'overlayId': identifier, 'componentReceiptSha256': '1' * 64}
        records = ({**job, 'state': 'running'}, {**job, 'state': 'interrupted'},
                   {**job, 'overlayId': 'other'}, {**job, 'componentReceiptSha256': None},
                   {**job, 'overlayCleanupRequired': True}, job, {**job, 'state': 'rolled-back'})
        stop = mock.Mock()
        stop.is_set.side_effect = [False] * len(records) + [True]
        with (mock.patch.object(self.service, 'read_core_operation_record', side_effect=records),
              mock.patch.object(self.service, 'core_operation_maintenance') as reconcile):
            self.service.supervise_completed_recovery(stop)
        self.assertEqual(reconcile.call_args_list, [mock.call(), mock.call()])
        self.assertFalse(self.service.job_file.exists())

    def test_terminal_cleanup_retries_only_the_verified_job_and_stops_after_three_attempts(self):
        identifier = str(uuid.uuid4())
        job = {'schema': 'orbis.host-service-job.v1', 'state': 'complete', 'worker': {},
               'id': identifier, 'overlayId': identifier, 'componentReceiptSha256': '1' * 64,
               'current': CURRENT, 'target': TARGET, 'maintenanceSettled': True, 'overlayCleanupRequired': True}
        SERVICE.write_private(self.service.job_file, job)
        overlay = self.service.core_overlay_manager
        overlay.settled.return_value = False
        overlay.finish.side_effect = ValueError('busy')
        stop = mock.Mock()
        stop.is_set.side_effect = [False] * 5 + [True]
        with (mock.patch.object(self.service, 'current_manifest', return_value=TARGET),
              mock.patch.object(SERVICE.HOST, 'current_core', return_value={'state': 'running', 'health': 'healthy'}),
              mock.patch.object(self.service, 'read_core_operation_record', return_value=job)):
            self.service.supervise_completed_recovery(stop)
            self.assertEqual(overlay.finish.call_count, 3)
            self.assertEqual(SERVICE.read_private(self.service.job_file), job)
            self.service.core_operation_maintenance(retry_cleanup={**job, 'id': 'different'})
            self.assertEqual(overlay.finish.call_count, 3)
            overlay.finish.side_effect = None
            overlay.settled.side_effect = [False, True]
            self.service.core_operation_maintenance(retry_cleanup=job)
            self.assertEqual(overlay.finish.call_count, 4)
            saved = SERVICE.read_private(self.service.job_file)
            self.assertNotIn('overlayCleanupRequired', saved)
            self.assertTrue(saved['maintenanceSettled'])
            self.assertEqual(saved['state'], 'complete')

    def test_background_recovery_observes_exit_and_retries_verified_cleanup_without_browser(self):
        job = {'schema': 'orbis.host-service-job.v1', 'id': 'a', 'overlayId': 'a', 'state': 'running', 'worker': {}}
        aborted = {**job, 'state': 'failed', 'preEffectAborted': True}
        pending = {**aborted, 'maintenanceSettled': True, 'overlayCleanupRequired': True}
        records = [job, aborted, pending, {**pending, 'overlayId': 'other'}, {**pending, 'preEffectAborted': False}]
        stop = mock.Mock()
        stop.is_set.side_effect = [False] * len(records) + [True]
        with (mock.patch.object(self.service, 'read_core_operation_record', side_effect=records),
              mock.patch.object(self.service, 'start_status_observation') as observe,
              mock.patch.object(self.service, 'core_operation_maintenance') as cleanup):
            self.service.supervise_completed_recovery(stop)
        self.assertEqual(observe.call_args_list, [mock.call(job), mock.call(aborted)])
        cleanup.assert_called_once_with(retry_cleanup=pending)

    def test_completed_recovery_retries_without_changing_update_progress(self):
        job = {'schema': 'orbis.host-service-job.v1', 'state': 'complete', 'worker': {},
               'componentReceiptSha256': '1' * 64, 'maintenanceSettled': True}
        records = ({**job, 'state': 'running'}, {**job, 'state': 'rolled-back'},
                   {**job, 'maintenanceSettled': False}, {**job, 'overlayCleanupRequired': True},
                   job, job, job)
        stop = mock.Mock()
        stop.is_set.side_effect = [False] * len(records) + [True]
        prepare = mock.Mock(side_effect=[ValueError('independent listener still starting'), True])
        with (mock.patch.object(self.service, 'read_core_operation_record', side_effect=records),
              mock.patch.object(SERVICE, '_trim_heap') as trim,
              mock.patch.object(SERVICE, 'load_script', return_value=SimpleNamespace(
                  prepare_completed_local_recovery=prepare)) as loader):
            self.service.supervise_completed_recovery(stop)
        self.assertEqual(trim.call_count, prepare.call_count)
        self.assertEqual(prepare.call_args_list, [mock.call(self.service, job)] * 2)
        loader.assert_called_once_with("orbis-host-service-upgrade.py", "orbis_completed_recovery")
        self.assertFalse(self.service.job_file.exists())

    def test_completed_recovery_backs_off_repeated_failures_and_resets_on_new_receipt(self):
        job_a = {'schema': 'orbis.host-service-job.v1', 'id': 'a', 'state': 'complete', 'worker': {},
                 'componentReceiptSha256': '1' * 64, 'maintenanceSettled': True}
        job_b = {**job_a, 'id': 'b', 'componentReceiptSha256': '2' * 64}
        records = [job_a, job_a, job_a, job_a, job_a, job_b]
        stop = mock.Mock()
        stop.is_set.side_effect = [False] * len(records) + [True]
        prepare = mock.Mock(side_effect=[ValueError('Host copy has an unexpected inventory')] * 3 + [True])
        with (mock.patch.object(self.service, 'read_core_operation_record', side_effect=records),
              mock.patch.object(SERVICE, '_trim_heap') as trim,
              mock.patch.object(SERVICE, 'load_script', return_value=SimpleNamespace(
                  prepare_completed_local_recovery=prepare))):
            self.service.supervise_completed_recovery(stop)
        self.assertEqual(trim.call_count, prepare.call_count)
        # First 3 failures run on the 20s cadence, 4th & 5th are deferred by backoff, and job_b resets immediately.
        self.assertEqual(prepare.call_args_list, [
            mock.call(self.service, job_a),
            mock.call(self.service, job_a),
            mock.call(self.service, job_a),
            mock.call(self.service, job_b),
        ])

    def test_daemon_restart_still_records_an_interrupted_job_by_default(self):
        SERVICE.write_private(self.service.job_file, {"state": "running", "message": "original operation"})
        restarted = SERVICE.HostService(self.root, "test-daemon", self.snapshots, self.state)
        self.assertEqual(SERVICE.read_private(restarted.job_file)["state"], "interrupted")

    def test_daemon_restart_asks_for_positive_independent_worker_ownership(self):
        job = {'state': 'running', 'id': str(uuid.uuid4()), 'worker': {'schema': 'fixture'}}
        SERVICE.write_private(self.service.job_file, job)
        worker = mock.Mock()
        original = SERVICE.load_script
        def module(name, key):
            return worker if name == 'orbis-host-upgrade-launcher.py' else original(name, key)
        with mock.patch.object(SERVICE, 'load_script', side_effect=module):
            restarted = SERVICE.HostService(self.root, 'test-daemon', self.snapshots, self.state)
        worker.live_worker.assert_called_once_with(restarted, job)
        worker.interrupt_unowned_worker.assert_not_called()
        self.assertEqual(SERVICE.read_private(self.service.job_file), job)
        worker.reset_mock()
        worker.live_worker.side_effect = ValueError('No live kernel proof')
        with mock.patch.object(SERVICE, 'load_script', side_effect=module):
            restarted = SERVICE.HostService(self.root, 'test-daemon', self.snapshots, self.state)
        worker.interrupt_unowned_worker.assert_called_once_with(restarted, job)

    def test_apply_dispatches_accepted_job_through_independent_process_boundary(self):
        self.worker_dispatch.stop()
        planned = self.service.plan(TARGET['tag'])
        worker = mock.Mock()
        original = SERVICE.load_script
        def module(name, key):
            return worker if name == 'orbis-host-upgrade-launcher.py' else original(name, key)
        def immediate(**options):
            return type('Immediate', (), {'start': lambda _: options['target'](*options.get('args', ()))})()
        def dispatch(service, job):
            self.assertEqual(SERVICE.read_private(service.job_file), job)
            self.assertEqual(job['state'], 'running')
            self.assertEqual(job['id'], planned['planId'])
            self.assertTrue(service.busy)
        worker.launch_worker.side_effect = dispatch
        with mock.patch.object(SERVICE, 'load_script', side_effect=module), \
                mock.patch.object(SERVICE.threading, 'Thread', side_effect=immediate), \
                mock.patch.object(SERVICE.UPDATE, 'apply_update') as effect:
            accepted, launch = self.service.apply(planned['planId'])
            self.assertEqual(accepted['jobId'], planned['planId'])
            worker.launch_worker.assert_not_called()
            launch()
        worker.launch_worker.assert_called_once()
        effect.assert_not_called()
        self.assertFalse(self.service.busy)
        self.assertEqual(SERVICE.read_private(self.service.job_file)['state'], 'running')

    def test_worker_loss_of_admission_cannot_publish_a_terminal_job(self):
        planned = self.service.plan(TARGET['tag'])
        self.service.apply(planned['planId'])
        job = SERVICE.read_private(self.service.job_file)
        admission = mock.Mock()
        admission.verify_bootstrap.side_effect = ValueError('worker source changed')
        with mock.patch.object(SERVICE.UPDATE, 'apply_update') as effect:
            with self.assertRaises(ValueError):
                self.service._run_update_job(job, admission=admission)
        effect.assert_not_called()
        self.assertEqual(SERVICE.read_private(self.service.job_file)['state'], 'running')
        self.assertFalse(self.service.busy)

    def test_dashboard_restart_rechecks_immutable_id_and_never_restarts_host(self):
        target = 'a' * 64
        with mock.patch.object(self.service, 'recovery_controller_id', return_value=target) as identity, \
                mock.patch.object(SERVICE.HOST, 'host_lock', return_value=nullcontext()), mock.patch.object(SERVICE.time, 'sleep'), \
                mock.patch.object(SERVICE.subprocess, 'run') as command, mock.patch.object(SERVICE.threading, 'Thread') as thread:
            receipt, launch = self.service.recovery_control('restart-orbis')
            self.assertEqual(receipt['state'], 'accepted')
            launch()
            thread.call_args.kwargs['target']()
            self.assertEqual(identity.call_count, 2)
            command.assert_called_once_with(['/usr/bin/docker','--context','test-daemon','restart','--time','45',target],
                                            capture_output=True, timeout=60, check=True)
            self.service.require_healthy_core.assert_not_called()

    def test_sentinel_interrupt_targets_one_current_worker_and_observes_exit(self):
        identifier = str(uuid.uuid4())
        job = {'id': identifier, 'state': 'running', 'worker': {'schema': 'fixture'}}
        SERVICE.write_private(self.service.job_file, job)
        with self.assertRaises(ValueError):
            self.service.interrupt_update(str(uuid.uuid4()))
        with mock.patch.object(SERVICE, 'load_script') as load, mock.patch.object(self.service, 'start_status_observation') as observe, \
                mock.patch.object(SERVICE.threading, 'Thread', side_effect=lambda target, daemon: mock.Mock(start=target)):
            receipt, launch = self.service.interrupt_update(identifier)
            self.assertEqual(receipt, {'jobId':identifier,'state':'accepted'})
            load.assert_not_called()
            advanced = {**job, 'phase': 'restarting'}
            SERVICE.write_private(self.service.job_file, advanced)
            launch()
            load.return_value.stop_update_workers.assert_called_once_with(identifier, reconciliation=False)
            observe.assert_called_once_with(advanced)
            SERVICE.write_private(self.service.job_file, {**job, 'worker': {'schema': 'different'}})
            launch()
            load.return_value.stop_update_workers.assert_called_once()
            SERVICE.write_private(self.service.job_file, {**job, 'state':'complete'})
            launch()
            load.return_value.stop_update_workers.assert_called_once()
            with self.assertRaises(ValueError):
                self.service.interrupt_update(identifier)

    def test_independent_interrupted_job_cannot_enter_the_legacy_recovery_worker(self):
        identifier = str(uuid.uuid4())
        job = {'schema': 'orbis.host-service-job.v1', 'id': identifier,
               'state': 'interrupted', 'worker': {'schema': 'fixture'},
               'snapshot': str(self.snapshots / f"orbis-{TARGET['tag']}-{identifier}"),
               'current': CURRENT, 'target': TARGET}
        SERVICE.write_private(self.service.job_file, job)
        worker = mock.Mock()
        with mock.patch.object(SERVICE.UPDATE, 'read_journal') as journal, \
                mock.patch.object(SERVICE.UPDATE, 'recover') as recover, \
                mock.patch.object(SERVICE, 'component_launcher', return_value=worker), \
                mock.patch.object(SERVICE.threading, 'Thread') as thread:
            thread.side_effect = lambda *, target, daemon: mock.Mock(start=target)
            accepted, launch = self.service.recover(identifier)
            self.assertEqual(accepted, {'jobId': identifier, 'state': 'recovering'})
            self.assertTrue(self.service.busy)
            worker.launch_reconciliation.assert_not_called()
            launch()
            worker.launch_reconciliation.assert_called_once_with(self.service, job)
            self.assertEqual(SERVICE.read_private(self.service.job_file), job)
            self.assertFalse(self.service.busy)
            journal.assert_not_called()
            recover.assert_not_called()

    def test_core_only_status_cannot_finalize_an_interrupted_independent_transaction(self):
        identifier = str(uuid.uuid4())
        snapshot = self.snapshots / f"orbis-{TARGET['tag']}-{identifier}"
        job = {'schema': 'orbis.host-service-job.v1', 'id': identifier, 'state': 'interrupted',
               'targetTag': TARGET['tag'], 'snapshot': str(snapshot), 'current': CURRENT, 'target': TARGET,
               'worker': {'schema': 'fixture'}}
        SERVICE.write_private(self.service.job_file, job)
        original = self.service.job_file.read_bytes()
        for phase, expected in (('complete', TARGET), ('rolled-back', CURRENT)):
            with self.subTest(phase=phase), mock.patch.object(self.service, 'state_matches', return_value=True), \
                    mock.patch.object(SERVICE.HOST, 'saved_state', return_value=expected), \
                    mock.patch.object(SERVICE.HOST, 'current_core', return_value={
                        'state': 'running', 'health': 'healthy', 'image': f"{expected['image']}@{expected['digest']}"}), \
                    mock.patch.object(self.service, 'complete_channel_change') as finalize:
                SERVICE.write_private(SERVICE.UPDATE.journal_path(snapshot), {'stage': phase})
                self.assertEqual(self.service.status()['job']['state'], 'interrupted')
                finalize.assert_not_called()
                self.assertEqual(self.service.job_file.read_bytes(), original)

    def test_status_reports_update_signature_policy_without_checking_a_release(self):
        with (mock.patch.object(SERVICE, 'manifest_for_tag') as verify_release,
              mock.patch.object(SERVICE.HOST, 'current_core', return_value={'state': 'absent'})):
            status = self.service.status()
        self.assertIn('sentinel-console.v1', status['capabilities'])
        verify_release.assert_not_called()
        self.assertEqual(status['publisherSignatureRequiredFrom'], SERVICE.POLICY.FIRST_SIGNED_RELEASE)
        self.assertTrue(SERVICE.POLICY.require_signature(status['publisherSignatureRequiredFrom'], SERVICE.POLICY.version_order))
        self.assertFalse(SERVICE.POLICY.require_signature('v0.9.13', SERVICE.POLICY.version_order))

    def test_recovery_direction_is_opt_in_and_follows_the_bound_manifests(self):
        for source, target, state in [(CURRENT, TARGET, 'update-recovery'), (TARGET, CURRENT, 'downgrade-recovery')]:
            SERVICE.write_private(self.service.job_file, {'schema': 'orbis.host-service-job.v1', 'state': 'interrupted',
                                                           'current': source, 'target': target})
            self.assertEqual(self.service.core_operation_maintenance(direction=True), {'state': state})
            self.assertEqual(self.service.core_operation_maintenance(), {'state': 'recovery'})

    def test_status_admits_only_one_exit_observer_and_hides_abort_until_drain_finishes(self):
        identifier = str(uuid.uuid4())
        job = {'schema': 'orbis.host-service-job.v1', 'id': identifier, 'state': 'running',
               'targetTag': TARGET['tag'], 'current': CURRENT, 'target': TARGET, 'overlayId': identifier,
               'worker': {'schema': 'fixture'}}
        SERVICE.write_private(self.service.job_file, job)
        draining, released, observed = threading.Event(), threading.Event(), threading.Event()
        overlay = self.service.core_overlay_manager
        overlay.settled.return_value = True

        def drain(_):
            draining.set()
            if not released.wait(3):
                raise ValueError('test did not release the overlay drain')

        def observe(service, accepted_job):
            try:
                SERVICE.write_private(service.job_file, {**accepted_job, 'state': 'failed', 'preEffectAborted': True,
                                                         'finishedAt': 1, 'message': 'Original intact'})
                service.core_operation_maintenance()
            finally:
                observed.set()

        overlay.finish.side_effect = drain
        worker = mock.Mock()
        worker.observe_worker_exit.side_effect = observe
        socket_path = Path(self.temp.name) / "maintenance.sock"
        server = SERVICE.UnixHTTPServer(str(socket_path), SERVICE.Handler)
        server.service = self.service
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def maintenance_status():
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.settimeout(1)
                client.connect(str(socket_path))
                client.sendall(b"GET /v1/core-operation/maintenance HTTP/1.0\r\nHost: localhost\r\n\r\n")
                with client.makefile("rb") as response:
                    header, body = response.read().split(b"\r\n\r\n", 1)
            return int(header.split(b" ")[1]), json.loads(body)

        with mock.patch.object(SERVICE, 'trusted_capture_peer', return_value=True), \
                mock.patch.object(SERVICE, 'load_script', return_value=worker), \
                mock.patch.object(SERVICE, 'component_runner', return_value=mock.Mock(read_progress=mock.Mock(return_value=None))), \
                mock.patch.object(SERVICE.HOST, 'saved_state', return_value=None), \
                mock.patch.object(SERVICE.HOST, 'current_core', return_value={'state': 'running', 'health': 'healthy'}):
            try:
                first = self.service.status()
                self.assertTrue(first['workerExitObservationAccepted'])
                self.assertIn(first['job']['state'], ('running', 'recovering'))
                self.assertTrue(draining.wait(1))
                self.assertEqual(SERVICE.read_private(self.service.job_file)['state'], 'failed')
                self.assertFalse(SERVICE.read_private(self.service.job_file)['maintenanceSettled'])
                public = self.service.status()
                self.assertEqual(public['job']['state'], 'recovering')
                self.assertIsNone(public['job']['finishedAt'])
                self.assertNotIn('workerExitObservationAccepted', public)
                self.assertEqual(maintenance_status(), (200, {'state': 'recovery'}))
                self.assertFalse(released.is_set())
                with self.assertRaisesRegex(ValueError, 'already observing'):
                    self.service.recover(identifier)
            finally:
                released.set()
                self.assertTrue(observed.wait(1))
            public = self.service.status()
            self.assertEqual(public['job']['state'], 'failed')
            self.assertEqual(public['job']['finishedAt'], 1)
            self.assertTrue(SERVICE.read_private(self.service.job_file)['maintenanceSettled'])
            self.assertEqual(maintenance_status(), (200, {'state': 'idle'}))
            worker.observe_worker_exit.assert_called_once_with(self.service, job)
            overlay.finish.assert_called_once()

    def test_pending_proved_abort_can_resume_maintenance_without_reobserving_original_worker(self):
        identifier = str(uuid.uuid4())
        job = {'schema': 'orbis.host-service-job.v1', 'id': identifier, 'state': 'failed', 'preEffectAborted': True,
               'targetTag': TARGET['tag'], 'current': CURRENT, 'target': TARGET, 'overlayId': identifier,
               'worker': {'schema': 'fixture'}, 'maintenanceSettled': False}
        SERVICE.write_private(self.service.job_file, job)
        settled = threading.Event()
        overlay = self.service.core_overlay_manager
        overlay.settled.return_value = True
        settle = self.service.core_operation_maintenance

        def maintenance(*, status_read=False):
            outcome = settle(status_read=status_read)
            if not status_read:
                settled.set()
            return outcome

        with mock.patch.object(self.service, 'core_operation_maintenance', side_effect=maintenance), \
                mock.patch.object(SERVICE, 'load_script') as load, \
                mock.patch.object(SERVICE.HOST, 'saved_state', return_value=None), \
                mock.patch.object(SERVICE.HOST, 'current_core', return_value={'state': 'running', 'health': 'healthy'}):
            self.assertEqual(self.service.core_operation_maintenance(status_read=True), {'state': 'recovery'})
            self.assertTrue(settled.wait(1))
            self.assertEqual(self.service.status()['job']['state'], 'failed')
            self.assertTrue(SERVICE.read_private(self.service.job_file)['maintenanceSettled'])
            load.assert_not_called()
            overlay.finish.assert_called_once()

    def test_cold_restore_status_initializes_while_update_admission_holds_its_lock(self):
        manager = mock.Mock()
        manager.maintenance.return_value = {"state": "idle"}
        module = mock.Mock()
        module.RestoreManager.return_value = manager
        done = threading.Event()
        observed, failures = [], []

        def status():
            try:
                observed.append(self.service.retained_restores().maintenance())
            except Exception as error:
                failures.append(type(error).__name__)
            finally:
                done.set()

        with mock.patch.object(SERVICE, "load_script", return_value=module):
            self.service.lock.acquire()
            worker = threading.Thread(target=status, daemon=True)
            try:
                worker.start()
                self.assertTrue(done.wait(1), "Maintenance readiness must not wait for update admission to release its lock")
            finally:
                self.service.lock.release()
                worker.join(2)
        self.assertFalse(worker.is_alive())
        self.assertEqual(failures, [])
        self.assertEqual(observed, [{"state": "idle"}])
        module.RestoreManager.assert_called_once_with(self.service)

    def wait_for_job(self):
        for _ in range(100):
            record = SERVICE.read_private(self.service.job_file)
            # Atomic rename makes the record visible before the worker has
            # synced the directory and released the maintenance lock.
            if record and record["state"] not in {"running", "recovering"} and not self.service.busy:
                return record
            time.sleep(0.01)
        self.fail("background update did not finish")

    def test_terminal_job_reconciles_a_stale_settled_flag_before_unlocking(self):
        identifier = str(uuid.uuid4())
        job = {'schema': 'orbis.host-service-job.v1', 'id': identifier, 'overlayId': identifier,
               'state': 'complete', 'current': CURRENT, 'target': TARGET, 'maintenanceSettled': True}
        SERVICE.write_private(self.service.job_file, job)
        overlay = self.service.core_overlay_manager
        overlay.settled.side_effect = [False, True]
        def finish(value):
            self.assertFalse(SERVICE.read_private(self.service.job_file)['maintenanceSettled'])
            self.assertEqual(value['id'], identifier)
        overlay.finish.side_effect = finish
        with mock.patch.object(self.service, 'current_manifest', return_value=TARGET), \
             mock.patch.object(SERVICE.HOST, 'current_core', return_value={'state': 'running', 'health': 'healthy'}):
            self.assertEqual(self.service.core_operation_maintenance(), {'state': 'idle'})
        overlay.finish.assert_called_once()
        self.assertTrue(SERVICE.read_private(self.service.job_file)['maintenanceSettled'])

    def test_failed_responder_teardown_keeps_healthy_core_usable_but_blocks_replacement(self):
        identifier = str(uuid.uuid4())
        job = {'schema': 'orbis.host-service-job.v1', 'id': identifier, 'overlayId': identifier,
               'state': 'complete', 'current': CURRENT, 'target': TARGET, 'maintenanceSettled': True}
        SERVICE.write_private(self.service.job_file, job)
        overlay = self.service.core_overlay_manager
        overlay.settled.return_value = False
        overlay.finish.side_effect = ValueError('responder remains active')
        with mock.patch.object(self.service, 'current_manifest', return_value=TARGET), \
             mock.patch.object(SERVICE.HOST, 'current_core', return_value={'state': 'running', 'health': 'healthy'}):
            self.assertEqual(self.service.core_operation_maintenance(), {'state': 'idle'})
        self.assertTrue(SERVICE.read_private(self.service.job_file)['maintenanceSettled'])
        self.assertTrue(SERVICE.read_private(self.service.job_file)['overlayCleanupRequired'])
        self.assertEqual(SERVICE.read_private(self.service.job_file)['state'], 'complete')
        for work in [lambda: self.service.plan(TARGET['tag']), lambda: self.service.apply(str(uuid.uuid4()))]:
            with self.assertRaisesRegex(ValueError, 'maintenance route needs recovery'):
                work()
        # An unresolved cleanup is recorded once; normal status polling does not
        # repeatedly inspect Docker or hold the healthy application's API.
        overlay.finish.reset_mock()
        self.assertEqual(self.service.core_operation_maintenance(), {'state': 'idle'})
        overlay.finish.assert_not_called()

    def test_rollback_and_early_failure_settle_only_against_the_previous_publication(self):
        for state in ['rolled-back', 'failed']:
            with self.subTest(state=state):
                identifier = str(uuid.uuid4())
                job = {'schema': 'orbis.host-service-job.v1', 'id': identifier, 'overlayId': identifier,
                       'state': state, 'current': CURRENT, 'target': TARGET}
                SERVICE.write_private(self.service.job_file, job)
                overlay = self.service.core_overlay_manager
                overlay.reset_mock()
                overlay.settled.return_value = True
                with mock.patch.object(SERVICE.HOST, 'current_core', return_value={'state': 'running', 'health': 'healthy'}):
                    self.assertEqual(self.service.core_operation_maintenance(), {'state': 'idle'})
                overlay.finish.assert_called_once()
                self.assertTrue(SERVICE.read_private(self.service.job_file)['maintenanceSettled'])

    def test_replaced_terminal_job_is_not_settled_using_an_old_health_observation(self):
        identifier = str(uuid.uuid4())
        job = {'schema': 'orbis.host-service-job.v1', 'id': identifier, 'overlayId': identifier,
               'state': 'complete', 'current': CURRENT, 'target': TARGET}
        SERVICE.write_private(self.service.job_file, job)
        replacement = {**job, 'id': str(uuid.uuid4()), 'state': 'running'}
        def health(*_):
            SERVICE.write_private(self.service.job_file, replacement)
            return {'state': 'running', 'health': 'healthy'}
        with mock.patch.object(self.service, 'current_manifest', return_value=TARGET), \
             mock.patch.object(SERVICE.HOST, 'current_core', side_effect=health):
            self.assertEqual(self.service.core_operation_maintenance(), {'state': 'checking'})
        self.service.core_overlay_manager.finish.assert_not_called()
        self.assertEqual(SERVICE.read_private(self.service.job_file), replacement)

    def restart_host(self):
        stack = ExitStack()
        actual_is_dir = SERVICE.Path.is_dir
        stack.enter_context(mock.patch.object(SERVICE.Path, "is_dir", autospec=True,
            side_effect=lambda path: path == Path('/run/systemd/system') or actual_is_dir(path)))
        stack.enter_context(mock.patch.object(SERVICE.os, "access", return_value=True))
        stack.enter_context(mock.patch.object(SERVICE, "boot_id", return_value="00000000-0000-4000-8000-000000000001"))
        stack.enter_context(mock.patch.object(SERVICE, "package_locks", side_effect=nullcontext))
        return stack

    def test_shutdown_cannot_be_substituted_for_restart_and_uses_only_poweroff(self):
        event = threading.Event()
        def request(*args, **kwargs):
            event.set()
            return mock.Mock(returncode=0)
        with self.restart_host(), mock.patch.object(SERVICE.subprocess, "run", side_effect=request) as command:
            plan = self.service.restart_plan()
            with self.assertRaises(ValueError):
                self.service.restart_apply(plan["planId"], "shutdown")
            with self.assertRaises(ValueError):
                self.service.recovery_control("shell")
            _, launch = self.service.recovery_control("shutdown")
            command.assert_not_called()
            launch()
            self.assertTrue(event.wait(2))
            # The mock signals before the worker finishes validating its lock files.
            # Keep the temporary installation alive until that critical section ends.
            with self.service.lock:
                self.assertEqual(command.call_args.args[0], ["/usr/bin/systemctl", "poweroff", "--no-block"])

    def test_dashboard_identity_ignores_retained_proxy_but_requires_one_canonical_controller(self):
        dashboard = {'Name': '/runtipi', 'Id': 'a' * 64, 'State': {'Status': 'running'},
                     'Config': {'Labels': {'com.docker.compose.project.working_dir': str(self.service.root)}}}
        members = {'runtipi': [dashboard], 'runtipi-reverse-proxy': [
            {'Name': '/runtipi-reverse-proxy', 'State': {'Status': 'running'}},
            {'Name': '/orbis-proxy-original-' + 'b' * 24, 'State': {'Status': 'exited'}}]}
        with (mock.patch.object(SERVICE.DISCOVERY, 'local_docker', return_value=True),
              mock.patch.object(SERVICE.HOST, '_core_service_members', return_value=members)):
            self.assertEqual(self.service.recovery_controller_id(), dashboard['Id'])
            for state in ("exited", "restarting"):
                dashboard["State"]["Status"] = state
                self.assertEqual(self.service.recovery_controller_id(restart=True), dashboard["Id"])
                with self.assertRaises(ValueError):
                    self.service.recovery_controller_id()
            dashboard["State"]["Status"] = "running"
            for rows in ([], [dashboard, dashboard], [{**dashboard, 'Name': '/old'}],
                         [{**dashboard, 'State': {'Status': 'exited'}}], [{**dashboard, 'Id': 'short'}]):
                members['runtipi'] = rows
                with self.assertRaises(ValueError):
                    self.service.recovery_controller_id()

    def test_dashboard_controls_use_only_verified_id_and_prepare_sentinel_first(self):
        target = 'b' * 64
        with (self.restart_host(), mock.patch.object(self.service, 'recovery_controller_id', return_value=target) as controller,
              mock.patch.object(SERVICE, 'sentinel_component_status', return_value={'available':True}) as sentinel,
              mock.patch.object(self.service, 'core_overlays') as overlay,
              mock.patch.object(SERVICE.subprocess, "run", return_value=mock.Mock(returncode=0)) as command,
              mock.patch.object(SERVICE.time, 'sleep'), mock.patch.object(SERVICE.threading, 'Thread') as thread):
            overlay.return_value.prepare_suspend.return_value = 'd' * 64
            receipt, launch = self.service.recovery_control('suspend')
            overlay.return_value.prepare_suspend.assert_called_once_with(receipt['jobId'], target)
            command.assert_not_called()
            launch()
            thread.call_args.kwargs['target']()
            self.assertFalse(self.service.busy)
            args = command.call_args.args[0]
            self.assertEqual(args[-2:], [target, 'd' * 64])
            self.assertNotIn('--on-active=5min', args)
            self.assertEqual(args[-4], str(os.getpid()))
            relay = self.service.tailscale_tcp
            for listeners in (relay.listeners, relay.udp.listeners):
                with mock.patch.dict(listeners, {'app': object()}):
                    _, launch = self.service.recovery_control('suspend')
                    launch()
                    thread.call_args.kwargs['target']()
                    self.assertEqual(command.call_args.args[0][-4], '0')
            command.reset_mock()
            _, launch = self.service.recovery_control('uninstall')
            launch()
            thread.call_args.kwargs['target']()
            commands = [call.args[0] for call in command.call_args_list]
            self.assertEqual(len(commands), 2)
            self.assertEqual(commands[0][-4:], ['stop', '--time', '45', target])
            self.assertEqual(commands[1][-2:], ['rm', target])
            self.assertNotIn('--force', commands[1])
            self.assertNotIn('-v', commands[1])
            command.reset_mock()
            controller.side_effect = [target, 'c' * 64]
            _, launch = self.service.recovery_control('uninstall')
            launch()
            thread.call_args.kwargs['target']()
            command.assert_not_called()
            controller.side_effect = None
            sentinel.return_value = {'available':False}
            with self.assertRaises(ValueError):
                self.service.recovery_control('suspend')
            command.assert_not_called()
            self.assertFalse(self.service.busy)

    def test_suspend_waits_out_lock_contention_and_keeps_package_worker_running(self):
        target = 'b' * 64
        SERVICE.write_private(self.service.package_job_file, {"state": "running"})
        with (self.restart_host(), mock.patch.object(self.service, 'recovery_controller_id', return_value=target),
              mock.patch.object(SERVICE, 'sentinel_component_status', return_value={'available': True}),
              mock.patch.object(self.service, 'core_overlays') as overlay,
              mock.patch.object(SERVICE.subprocess, "run") as command,
              mock.patch.object(SERVICE.time, 'sleep'), mock.patch.object(SERVICE.threading, 'Thread') as thread):
            overlay.return_value.prepare_suspend.return_value = 'd' * 64
            busy = ValueError("another Orbis host operation is in progress")
            busy.__cause__ = BlockingIOError()
            with mock.patch.object(SERVICE.HOST, 'host_lock', side_effect=[busy, nullcontext(), busy, nullcontext()]):
                receipt, launch = self.service.recovery_control('suspend')
                launch()
                thread.call_args.kwargs['target']()
            SERVICE.package_locks.assert_not_called()
            overlay.return_value.prepare_suspend.assert_called_once_with(receipt['jobId'], target)
            command.assert_called_once()
            self.assertEqual(command.call_args.args[0][-4], '0')
            self.assertFalse(self.service.busy)

    def test_suspend_accepts_a_starting_verified_controller_but_rejects_a_changed_image(self):
        current = dict(enrolled=True, imageMatches=True, coreState='running', coreHealth='starting')
        with mock.patch.object(self.service, 'status', return_value=current):
            SERVICE.HostService.require_healthy_core(self.service, suspending=True)
            with self.assertRaises(ValueError):
                SERVICE.HostService.require_healthy_core(self.service)
            current['imageMatches'] = False
            with self.assertRaises(ValueError):
                SERVICE.HostService.require_healthy_core(self.service, suspending=True)

    def test_restart_review_alone_never_requests_a_reboot(self):
        with self.restart_host(), mock.patch.object(SERVICE.subprocess, "run") as command:
            plan = self.service.restart_plan()
            self.assertGreater(plan["expiresAt"], time.time())
            self.assertIsNone(self.service.restart_status()["job"])
            command.assert_not_called()

    def test_restart_uses_one_fixed_command_and_is_completed_only_on_a_new_boot(self):
        requested = threading.Event()
        def reboot(*args, **kwargs):
            requested.set()
            return mock.Mock(returncode=0)
        with self.restart_host(), mock.patch.object(SERVICE.subprocess, "run", side_effect=reboot) as command:
            plan = self.service.restart_plan()
            result, launch = self.service.restart_apply(plan["planId"])
            self.assertEqual(result, {"jobId": plan["planId"], "state": "restarting"})
            command.assert_not_called()
            launch()
            self.assertTrue(requested.wait(2))
            with self.service.lock:
                self.assertEqual(command.call_args.args[0], ["/usr/bin/systemctl", "reboot", "--no-block"])
            self.assertEqual(command.call_count, 1)
            restarted_helper = SERVICE.HostService(self.root, "test-daemon", self.snapshots, self.state)
            self.assertEqual(restarted_helper.restart_status()["job"]["state"], "restarting")
            with self.assertRaisesRegex(ValueError, "server is restarting"):
                restarted_helper.plan(TARGET["tag"])
            with self.assertRaisesRegex(ValueError, "server is restarting"):
                self.service.restart_apply(plan["planId"])
            with mock.patch.object(SERVICE, "boot_id", return_value="00000000-0000-4000-8000-000000000002"):
                self.assertEqual(restarted_helper.restart_status()["job"]["state"], "complete")

    def test_restart_refuses_stale_changed_and_used_review_without_running_anything(self):
        with self.restart_host(), mock.patch.object(SERVICE.subprocess, "run") as command:
            for mutation in ("expired", "future", "bootId", "root", "dockerContext", "consumedAt"):
                with self.subTest(mutation=mutation):
                    planned = self.service.restart_plan()
                    file = self.state / f"restart-plan-{planned['planId']}.json"
                    record = SERVICE.read_private(file)
                    if mutation == "expired":
                        record["createdAt"] = time.time() - SERVICE.RESTART_PLAN_TTL_SECONDS - 1
                    elif mutation == "future":
                        record["createdAt"] = time.time() + 30
                    else:
                        record[mutation] = "changed"
                    SERVICE.write_private(file, record)
                    with self.assertRaisesRegex(ValueError, "restart plan is missing, changed"):
                        self.service.restart_apply(planned["planId"])
            command.assert_not_called()
            self.assertIsNone(SERVICE.read_private(self.service.restart_job_file))

    def test_restart_blocks_conflicting_jobs_maintenance_and_host_lock(self):
        with self.restart_host(), mock.patch.object(SERVICE.subprocess, "run") as command:
            for target, states in ((self.service.job_file, ("running", "recovering", "interrupted")), (self.service.package_job_file, ("queued", "running", "failed", "interrupted"))):
                for state in states:
                    with self.subTest(file=target.name, state=state):
                        SERVICE.write_private(target, {"state": state})
                        with self.assertRaises(ValueError):
                            self.service.restart_plan()
                        target.unlink()
            SERVICE.write_private(self.service.maintenance_file, {})
            with self.assertRaisesRegex(ValueError, "maintenance"):
                self.service.restart_plan()
            self.service.maintenance_file.unlink()
            with SERVICE.HOST.host_lock(self.root):
                with self.assertRaisesRegex(ValueError, "another Orbis host operation"):
                    self.service.restart_plan()
            command.assert_not_called()

    def test_pending_restart_blocks_all_new_core_and_package_writes(self):
        with self.restart_host():
            planned = self.service.restart_plan()
            self.service.restart_apply(planned["planId"])
            for operation in (
                lambda: self.service.plan(TARGET["tag"]), lambda: self.service.apply(planned["planId"]),
                lambda: self.service.recover(planned["planId"]), lambda: self.service.package_plan(["base-files"]),
                lambda: self.service.package_apply(planned["planId"]),
            ):
                with self.assertRaisesRegex(ValueError, "server is restarting"):
                    operation()

    def test_failed_restart_is_reported_and_consumed_review_cannot_be_replayed(self):
        with self.restart_host(), mock.patch.object(SERVICE.subprocess, "run", return_value=mock.Mock(returncode=1, stderr="SECRET")):
            planned = self.service.restart_plan()
            _, launch = self.service.restart_apply(planned["planId"])
            launch()
            for _ in range(100):
                job = self.service.restart_status()["job"]
                if job["state"] == "failed":
                    break
                time.sleep(0.01)
            self.assertEqual(job["state"], "failed")
            self.assertNotIn("SECRET", job["message"])
            with self.assertRaisesRegex(ValueError, "already used"):
                self.service.restart_apply(planned["planId"])

    def test_uncertain_systemd_request_stays_blocked_instead_of_allowing_an_update(self):
        with self.restart_host(), mock.patch.object(SERVICE.subprocess, "run", side_effect=SERVICE.subprocess.TimeoutExpired("systemctl", 10)):
            planned = self.service.restart_plan()
            _, launch = self.service.restart_apply(planned["planId"])
            launch()
            for _ in range(100):
                job = self.service.restart_status()["job"]
                if "could not be confirmed" in job["message"]:
                    break
                time.sleep(0.01)
            self.assertEqual(job["state"], "restarting")
            self.assertIn("could not be confirmed", job["message"])
            with self.assertRaisesRegex(ValueError, "server is restarting"):
                self.service.package_plan(["base-files"])

    def test_worker_rechecks_locks_after_the_response_before_requesting_restart(self):
        with self.restart_host(), mock.patch.object(SERVICE.subprocess, "run") as command:
            planned = self.service.restart_plan()
            _, launch = self.service.restart_apply(planned["planId"])
            with mock.patch.object(SERVICE, "package_locks", side_effect=ValueError("package manager became active")):
                launch()
                for _ in range(100):
                    if self.service.restart_status()["job"]["state"] == "failed":
                        break
                    time.sleep(0.01)
            self.assertEqual(self.service.restart_status()["job"]["state"], "failed")
            command.assert_not_called()

    def test_non_systemd_host_has_an_explicit_restart_unavailable_reason(self):
        with mock.patch.object(SERVICE.Path, "is_dir", return_value=False), mock.patch.object(SERVICE.subprocess, "run") as command:
            self.assertEqual(self.service.restart_status(), {"available": False, "reason": "Server restart requires a systemd host.", "job": None})
            command.assert_not_called()

    def test_restart_package_lock_probe_uses_only_fixed_paths_and_rejects_active_apt(self):
        with mock.patch.object(SERVICE.os, "open", return_value=51) as opened, mock.patch.object(SERVICE.os, "close") as closed, mock.patch.object(SERVICE.HOST.fcntl, "lockf", side_effect=BlockingIOError):
            with self.assertRaisesRegex(ValueError, "package manager is active"):
                with SERVICE.package_locks():
                    self.fail("locked package manager was ignored")
            opened.assert_called_once_with("/var/lib/dpkg/lock-frontend", SERVICE.os.O_RDWR | SERVICE.os.O_NOFOLLOW)
            closed.assert_called_once_with(51)

    def test_installer_only_upgrade_still_needs_the_reviewed_plan(self):
        target = manifest('v1.0.0', 'c')
        with mock.patch.object(SERVICE, 'manifest_for_tag', return_value=target):
            with self.assertRaisesRegex(ValueError, "CLI installer"):
                self.service.plan(target["tag"])
            planned = self.service.plan(target["tag"], installer=True)
            self.assertEqual(planned["targetDigest"], target["digest"])

    def test_plan_binds_target_and_update_uses_the_same_snapshot(self):
        planned = self.service.plan(TARGET["tag"])
        self.assertEqual(planned["snapshotBytes"], 12345)
        self.assertEqual(planned["targetDigest"], TARGET["digest"])
        with mock.patch.object(SERVICE.UPDATE, "apply_update") as update:
            accepted, launch = self.service.apply(planned["planId"])
            self.assertEqual(accepted["state"], "running")
            launch()
            job = self.wait_for_job()
        self.assertEqual(job["state"], "complete")
        args = update.call_args.args
        self.assertEqual(args[0:4], (self.root, CURRENT, TARGET, "test-daemon"))
        self.assertEqual(args[4], Path(job["snapshot"]))
        self.assertEqual(args[4].parent, self.snapshots)

    def test_no_backup_plan_is_bound_before_overlay_effects_and_worker_dispatch(self):
        modern = {**TARGET, 'installationProtocol': SERVICE.PLAN.INSTALLATION_PROTOCOL}
        with mock.patch.object(SERVICE, 'manifest_for_tag', return_value=modern), mock.patch.object(
            SERVICE.UPDATE, 'update_plan', return_value={'snapshotBytes': 0, 'backupPolicy': 'none'}
        ):
            planned = self.service.plan(TARGET['tag'])
            self.assertEqual(planned['backupPolicy'], 'none')
            self.assertEqual(planned['snapshotBytes'], 0)
            with mock.patch.object(SERVICE.UPDATE, 'apply_update') as update:
                _, launch = self.service.apply(planned['planId'])
                launch()
                job = self.wait_for_job()
            self.assertEqual(job['backupPolicy'], 'none')
            self.assertEqual(update.call_args.kwargs['expected_backup_policy'], 'none')

    def test_old_or_changed_backup_plan_cannot_acquire_overlay_or_launch_worker(self):
        for missing in (True, False):
            with self.subTest(missing=missing):
                planned = self.service.plan(TARGET['tag'])
                path = self.state / f"plan-{planned['planId']}.json"
                record = SERVICE.read_private(path)
                if missing:
                    record.pop('backupPolicy')
                else:
                    record['backupPolicy'] = 'none'
                SERVICE.write_private(path, record)
                self.service.core_overlay_manager.reset_mock()
                with mock.patch.object(SERVICE.UPDATE, 'update_plan', side_effect=AssertionError('Apply must not repeat the full preflight')), \
                        mock.patch.object(SERVICE.UPDATE, 'apply_update') as worker:
                    with self.assertRaisesRegex(ValueError, 'new plan'):
                        self.service.apply(planned['planId'])
                self.service.core_overlay_manager.begin.assert_not_called()
                self.service.core_overlay_manager.reconcile_unaccepted.assert_not_called()
                worker.assert_not_called()
                self.assertFalse(self.service.job_file.exists())

    def test_interrupted_no_backup_update_reports_review_without_restore_claim(self):
        modern = {**TARGET, 'installationProtocol': SERVICE.PLAN.INSTALLATION_PROTOCOL}
        with mock.patch.object(SERVICE, 'manifest_for_tag', return_value=modern), mock.patch.object(
            SERVICE.UPDATE, 'update_plan', return_value={'snapshotBytes': 0, 'backupPolicy': 'none'}
        ):
            planned = self.service.plan(TARGET['tag'])
            def interrupted(root, current, target, context, snapshot, **options):
                SERVICE.UPDATE.write_journal(snapshot, {
                    'schema': SERVICE.UPDATE.NO_BACKUP_JOURNAL_SCHEMA, 'backupPolicy': 'none',
                    'checkpoint': {'backupPolicy': 'none'}, 'backupScope': SERVICE.UPDATE.CONTROLLER.SCOPE,
                    'root': str(root), 'dockerContext': context, 'snapshot': str(snapshot),
                    'previousDigest': current['digest'], 'targetDigest': target['digest'],
                    'stage': 'recovery-required', 'failureStage': 'staged', 'failureType': 'RuntimeError',
                    'failureCode': 'recovery-required',
                })
                raise RuntimeError('PRIVATE_FIXTURE')
            with mock.patch.object(SERVICE.UPDATE, 'apply_update', side_effect=interrupted):
                _, launch = self.service.apply(planned['planId'])
                launch()
                job = self.wait_for_job()
        self.assertEqual(job['state'], 'interrupted')
        self.assertEqual(job['message'], SERVICE.UPDATE.FAILURE_MESSAGES['recovery-required'])
        self.assertNotIn('restored', job['message'])
        self.assertNotIn('PRIVATE_FIXTURE', json.dumps(job))
        journal = SERVICE.read_private(SERVICE.UPDATE.journal_path(Path(job['snapshot'])))
        with mock.patch.object(self.service, 'read_core_operation_record', side_effect=[job, journal]), \
                mock.patch.object(SERVICE.HOST, 'docker', side_effect=AssertionError('Observer cannot run Docker')):
            public = self.service.core_operation_progress()
        self.assertEqual(public['job']['state'], 'interrupted')
        self.assertIsNone(public['job']['phase'])
        for failure_type, issue in [('MountTableChanged', 'mount-table-changed'), ('ValueError', 'recovery-required')]:
            with mock.patch.object(self.service, 'read_core_operation_record', side_effect=[
                    job, {**journal, 'failureType': failure_type, 'progressPhase': 'restarting'}]):
                report = self.service.interruption_details(public)
            self.assertEqual(report['job'], {**public['job'], 'phase': 'restarting', 'issue': issue})
        with mock.patch.object(self.service, 'read_core_operation_record', side_effect=ValueError('private')):
            self.assertEqual(self.service.interruption_details(public), public)
        for change in ({'backupPolicy': 'automatic'}, {'checkpoint': {'backupPolicy': 'automatic'}},
                       {'schema': SERVICE.UPDATE.JOURNAL_SCHEMA}, {'checkpoint': []},
                       {'backupScope': 'other'}):
            self.assertFalse(self.service.update_journal_matches(job, {**journal, **change}))

    def test_pre_downtime_recovery_reports_abort_instead_of_a_restore(self):
        planned = self.service.plan(TARGET['tag'])
        snapshot = self.snapshots / f"orbis-{TARGET['tag']}-{planned['planId']}"
        job = {'schema': 'orbis.host-service-job.v1', 'id': planned['planId'], 'state': 'interrupted',
               'snapshot': str(snapshot), 'targetTag': TARGET['tag'], 'current': CURRENT, 'target': TARGET}
        SERVICE.write_private(self.service.job_file, job)
        def abort(*args, **options):
            SERVICE.UPDATE.write_journal(snapshot, {'stage': 'aborted'})
            return {'result': 'aborted-before-downtime', 'releaseTag': CURRENT['tag']}
        with (mock.patch.object(SERVICE.UPDATE, 'read_journal', return_value={'stage': 'pulled'}),
              mock.patch.object(SERVICE.UPDATE, 'recover', side_effect=abort),
              mock.patch.object(SERVICE.HOST, 'current_core', return_value={'state': 'running', 'health': 'healthy'})):
            _, launch = self.service.recover(planned['planId'])
            launch()
            result = self.wait_for_job()
        self.assertEqual(result['state'], 'failed')
        self.assertTrue(result['maintenanceSettled'])
        self.assertIn('stopped before restarting', result['message'])
        self.assertNotIn('restored', result['message'])

    def test_recovery_cannot_cross_between_approved_backup_modes(self):
        planned = self.service.plan(TARGET['tag'])
        snapshot = self.snapshots / f"orbis-{TARGET['tag']}-{planned['planId']}"
        job = {'schema': 'orbis.host-service-job.v1', 'id': planned['planId'], 'state': 'interrupted',
               'snapshot': str(snapshot), 'targetTag': TARGET['tag'], 'current': CURRENT, 'target': TARGET}
        no_backup = {'schema': SERVICE.UPDATE.NO_BACKUP_JOURNAL_SCHEMA, 'backupPolicy': 'none',
                     'checkpoint': {'backupPolicy': 'none'}, 'backupScope': SERVICE.UPDATE.CONTROLLER.SCOPE,
                     'stage': 'recovery-required'}
        for job_policy, journal in [('none', {'stage': 'staged'}), ('automatic', no_backup)]:
            with self.subTest(job_policy=job_policy):
                SERVICE.write_private(self.service.job_file, {**job, 'backupPolicy': job_policy})
                self.service.core_overlay_manager.reset_mock()
                with mock.patch.object(SERVICE.UPDATE, 'read_journal', return_value=journal), \
                        mock.patch.object(SERVICE.UPDATE, 'recover') as worker:
                    with self.assertRaisesRegex(ValueError, 'backup policy changed'):
                        self.service.recover(planned['planId'])
                self.service.core_overlay_manager.resume.assert_not_called()
                worker.assert_not_called()
                self.assertFalse(self.service.busy)

    def test_overlay_preflight_failure_aborts_before_accepting_job_and_preserves_error(self):
        planned = self.service.plan(TARGET['tag'])
        original = ValueError('Orbis or its proxy has a stale Docker connection')
        overlays = self.service.core_overlay_manager
        overlays.ready.side_effect = original
        overlays.abort.side_effect = ValueError('abort requires recovery')
        with self.assertRaises(ValueError) as raised:
            self.service.apply(planned['planId'])
        self.assertIs(raised.exception, original)
        overlays.abort.assert_called_once_with(planned['planId'])
        self.assertFalse(self.service.job_file.exists())
        self.assertFalse(self.service.busy)

    def test_durable_job_is_accepted_even_if_acceptance_receipt_reply_is_lost(self):
        planned = self.service.plan(TARGET['tag'])
        overlays = self.service.core_overlay_manager
        observed = []
        def lost(job):
            observed.append(SERVICE.read_private(self.service.job_file)['id'])
            raise OSError('receipt reply lost')
        overlays.accept.side_effect = lost
        with mock.patch.object(SERVICE.UPDATE, 'apply_update'):
            accepted, launch = self.service.apply(planned['planId'])
            self.assertEqual(observed, [planned['planId']])
            self.assertEqual(accepted['state'], 'running')
            launch()
            job = self.wait_for_job()
        self.assertEqual(job['state'], 'complete')
        overlays.abort.assert_not_called()

    def test_helper_maintenance_rejects_new_core_operations(self):
        planned = self.service.plan(TARGET["tag"])
        SERVICE.write_private(self.service.maintenance_file, {"schema": "orbis.helper-upgrade.v1"})
        with self.assertRaisesRegex(ValueError, "maintenance"):
            self.service.plan(TARGET["tag"])
        with self.assertRaisesRegex(ValueError, "maintenance"):
            self.service.apply(planned["planId"])
        with self.assertRaisesRegex(ValueError, "maintenance"):
            self.service.recover(planned["planId"])

    def test_package_plan_is_rechecked_and_launched_as_a_fixed_systemd_unit(self):
        simulation = {
            "selected": [{"name": "base-files:arm64", "installedVersion": "1", "candidateVersion": "2", "sources": [{"trusted": True}]}],
            "operations": [{"name": "base-files", "installedVersion": "1", "candidateVersion": "2", "action": "upgrade"}],
        }
        with mock.patch.object(SERVICE.PACKAGES, "simulate_upgrades", return_value=simulation), mock.patch.object(
            SERVICE.subprocess, "run", return_value=mock.Mock(returncode=0)
        ) as launched:
            plan = self.service.package_plan(["base-files:arm64"])
            self.assertEqual(plan["expiresAt"], plan["createdAt"] + SERVICE.PLAN_TTL_SECONDS)
            accepted = self.service.package_apply(plan["planId"])
        self.assertEqual(accepted, {"jobId": plan["planId"], "state": "queued"})
        self.assertEqual(SERVICE.read_private(self.service.package_job_file)["state"], "queued")
        command = launched.call_args.args[0]
        self.assertEqual(command[:2], ["/usr/bin/systemd-run", f"--unit=orbis-package-{plan['planId']}"])
        self.assertIn("-B", command)
        self.assertEqual(command[-1], plan["planId"])
        with self.assertRaisesRegex(ValueError, "host package transaction"):
            self.service.plan(TARGET["tag"])
        finished = SERVICE.read_private(self.service.package_job_file)
        finished["state"] = "complete"
        SERVICE.write_private(self.service.package_job_file, finished)
        with self.assertRaisesRegex(ValueError, "already applied"):
            self.service.package_apply(plan["planId"])

    def test_package_apply_refuses_stale_apt_candidates(self):
        simulation = {"selected": [{"name": "base-files:arm64", "candidateVersion": "2"}], "operations": [{"name": "base-files", "candidateVersion": "2"}]}
        with mock.patch.object(SERVICE.PACKAGES, "simulate_upgrades", return_value=simulation) as simulate:
            plan = self.service.package_plan(["base-files:arm64"])
            simulate.return_value = {"selected": [{"name": "base-files:arm64", "candidateVersion": "3"}], "operations": []}
            with self.assertRaisesRegex(ValueError, "changed"):
                self.service.package_apply(plan["planId"])
        self.assertIsNone(SERVICE.read_private(self.service.package_job_file))

    def test_setup_requires_missing_tools_and_cannot_queue_twice(self):
        with mock.patch.object(SERVICE.PACKAGES, "setup_tools", return_value=None) as tools, mock.patch.object(
            SERVICE.subprocess, "run", return_value=mock.Mock(returncode=0)
        ) as launch:
            with self.assertRaisesRegex(ValueError, "already installed"):
                self.service.package_setup()
            tools.return_value = (["/usr/bin/dnf", "-y", "install"], ["PackageKit"])
            result = self.service.package_setup()
            self.assertEqual(self.service.package_job_status()["job"]["kind"], "setup")
            self.assertEqual(launch.call_args.args[0][-1], result["jobId"])
            plan = SERVICE.read_private(self.state / f"package-plan-{result['jobId']}.json")
            self.assertEqual(plan["tools"], ["PackageKit"])
            with self.assertRaisesRegex(ValueError, "host package transaction"):
                self.service.package_setup()

    def test_refresh_uses_a_distinct_plan_and_the_existing_isolated_worker(self):
        with mock.patch.object(SERVICE.PACKAGES, "require_apt_host"), mock.patch.object(
            SERVICE.subprocess, "run", return_value=mock.Mock(returncode=0)
        ) as launch:
            result = self.service.package_refresh()
        record = SERVICE.read_private(self.state / f"package-plan-{result['jobId']}.json")
        self.assertEqual(record["schema"], "orbis.package-refresh.v1")
        self.assertEqual(set(record), {"schema", "id", "root", "createdAt"})
        self.assertEqual(self.service.package_job_status()["job"]["kind"], "refresh")
        self.assertEqual(launch.call_args.args[0][-1], result["jobId"])
        with self.assertRaisesRegex(ValueError, "host package transaction"):
            self.service.package_refresh()

    def test_package_checks_preserve_one_completed_update_and_its_redacted_log(self):
        identifier = str(uuid.uuid4())
        log = self.state / f"package-job-{identifier}.log"
        log.write_text("Installed curl\ntoken=private-value\n")
        log.chmod(0o600)
        SERVICE.write_private(self.service.package_job_file, {
            "schema": "orbis.package-job.v1", "id": identifier, "state": "complete", "operationCount": 1,
        })
        with mock.patch.object(SERVICE.PACKAGES, "package_manager"), mock.patch.object(self.service, "launch_package_worker"):
            for _ in range(2):
                self.service.package_refresh()
                self.assertNotIn("lastUpdate", self.service.package_job_status()["job"])
                job = SERVICE.read_private(self.service.package_job_file)
                self.assertNotIn("output", job["lastUpdate"])
                self.assertNotIn("lastUpdate", job["lastUpdate"])
                job["state"] = "complete"
                SERVICE.write_private(self.service.package_job_file, job)
                history = self.service.package_job_status()["job"]["lastUpdate"]
                self.assertEqual(history["id"], identifier)
                self.assertEqual(history["operationCount"], 1)
                self.assertEqual(history["output"]["text"], "Installed curl\ntoken=[redacted]\n")

        job["lastUpdate"]["id"] = "../invalid"
        SERVICE.write_private(self.service.package_job_file, job)
        self.assertNotIn("lastUpdate", self.service.package_job_status()["job"])

    def test_legacy_refresh_recovers_only_the_previous_install_log_not_a_success_result(self):
        self.enterContext(mock.patch.object(SERVICE.HOST.AUTHORITY, "OWNER", os.geteuid()))
        identifier = str(uuid.uuid4())
        log = self.state / f'package-job-{identifier}.log'
        log.write_text("Installed curl\ntoken=private-value\n")
        log.chmod(0o600)
        SERVICE.write_private(self.state / f'package-plan-{identifier}.json', {
            'schema':'orbis.package-plan.v1', 'id':identifier, 'operations':[{}], 'root':str(self.service.root)})
        for schema, root in [('orbis.package-refresh.v1', str(self.service.root)), ('orbis.package-plan.v1', '/other')]:
            other = str(uuid.uuid4())
            path = self.state / f'package-job-{other}.log'
            path.write_text('wrong log')
            path.chmod(0o600)
            SERVICE.write_private(self.state / f'package-plan-{other}.json', {
                'schema':schema, 'id':other, 'operations':[{}], 'root':root})
        job = {'id':str(uuid.uuid4()), 'kind':'refresh', 'state':'complete'}
        result = self.service.public_package_job(job)
        self.assertNotIn('lastUpdate', result)
        self.assertEqual(result['lastUpdateOutput']['text'], 'Installed curl\ntoken=[redacted]\n')
        log.unlink()
        self.assertNotIn('lastUpdateOutput', self.service.public_package_job(job))

    def test_only_stopped_index_refreshes_are_retryable_not_failed_installations(self):
        job = {"id": str(uuid.uuid4()), "state": "failed", "kind": "refresh"}
        with mock.patch.object(SERVICE.subprocess, "run", return_value=mock.Mock(returncode=0, stdout="inactive\n")) as probe:
            self.assertTrue(self.service.refresh_retryable(job))
            self.assertFalse(self.service.refresh_retryable({**job, "kind": "install"}))
            self.assertFalse(self.service.refresh_retryable({**job, "state": "running"}))
            self.assertFalse(self.service.refresh_retryable({**job, "id": "not-an-id; shell"}))
            self.assertEqual(probe.call_count, 1)
        for state in ("active", "activating", "unknown"):
            with mock.patch.object(SERVICE.subprocess, "run", return_value=mock.Mock(returncode=0, stdout=state)):
                self.assertFalse(self.service.refresh_retryable(job))

    def test_failed_refresh_can_be_rechecked_but_does_not_enable_an_install(self):
        job = {"id": str(uuid.uuid4()), "state": "failed", "kind": "refresh"}
        with mock.patch.object(self.service, "require_healthy_core"), mock.patch.object(self.service, "package_job_status", return_value={"job": job}), \
             mock.patch.object(SERVICE.subprocess, "run", return_value=mock.Mock(returncode=0, stdout="inactive\n")):
            self.assertEqual(self.service.require_package_ready(allow_refresh_retry=True), job)
            with self.assertRaisesRegex(ValueError, "previous host package transaction"):
                self.service.require_package_ready()

    def test_lost_worker_launch_response_cannot_overwrite_a_completed_transaction(self):
        simulation = {"selected": [{"name": "base-files:arm64", "candidateVersion": "2"}], "operations": [{"name": "base-files", "candidateVersion": "2"}]}
        def completed(command, **kwargs):
            job = SERVICE.read_private(self.service.package_job_file)
            job["state"] = "complete"
            SERVICE.write_private(self.service.package_job_file, job)
            raise subprocess.TimeoutExpired(command, 10)
        with mock.patch.object(SERVICE.PACKAGES, "simulate_upgrades", return_value=simulation), mock.patch.object(SERVICE.subprocess, "run", side_effect=completed):
            plan = self.service.package_plan(["base-files:arm64"])
            accepted = self.service.package_apply(plan["planId"])
        self.assertEqual(accepted["jobId"], plan["planId"])
        self.assertEqual(self.service.package_job_status()["job"]["state"], "complete")

    def test_inactive_unit_observation_cannot_clobber_a_worker_holding_the_transaction_lock(self):
        identifier = str(uuid.uuid4())
        job = {"schema": "orbis.package-job.v1", "id": identifier, "state": "running", "createdAt": time.time() - 10}
        SERVICE.write_private(self.service.package_job_file, job)
        with SERVICE.HOST.host_lock(self.root), mock.patch.object(SERVICE.subprocess, "run", return_value=mock.Mock(returncode=0, stdout="inactive\n")):
            self.assertEqual(self.service.package_job_status()["job"]["state"], "running")
            job["state"] = "complete"
            SERVICE.write_private(self.service.package_job_file, job)
        self.assertEqual(self.service.package_job_status()["job"]["state"], "complete")

    def test_package_changes_require_a_healthy_enrolled_core(self):
        with mock.patch.object(
            self.service,
            "status",
            return_value={"enrolled": False, "imageMatches": False, "coreState": "running", "coreHealth": "healthy"},
        ):
            with self.assertRaisesRegex(ValueError, "healthy enrolled"):
                SERVICE.HostService.require_healthy_core(self.service)

    def test_inactive_package_worker_is_reported_as_interrupted(self):
        job_id = "00000000-0000-4000-8000-000000000000"
        SERVICE.write_private(
            self.service.package_job_file,
            {"schema": "orbis.package-job.v1", "id": job_id, "state": "running", "createdAt": time.time() - 10},
        )
        with mock.patch.object(SERVICE.subprocess, "run", return_value=mock.Mock(returncode=0, stdout="inactive\n")):
            status = self.service.package_job_status()
        self.assertEqual(status["job"]["state"], "interrupted")
        with self.assertRaisesRegex(ValueError, "host package transaction"):
            self.service.plan(TARGET["tag"])

    def test_plan_cannot_be_reused_after_installed_release_changes(self):
        planned = self.service.plan(TARGET["tag"])
        with mock.patch.object(self.service, "current_manifest", return_value=TARGET):
            with self.assertRaisesRegex(ValueError, "changed since the update plan"):
                self.service.apply(planned["planId"])
        self.assertIsNone(SERVICE.read_private(self.service.job_file))

    def test_failed_transaction_reports_verified_rollback(self):
        planned = self.service.plan(TARGET["tag"])

        def fail_after_rollback(root, current, target, context, snapshot, *, controller_state_dir, **kwargs):
            self.assertEqual(controller_state_dir, self.service.state_dir)
            SERVICE.write_private(SERVICE.UPDATE.journal_path(snapshot), {"stage": "rolled-back"})
            raise RuntimeError("synthetic start failure")

        with (mock.patch.object(SERVICE.UPDATE, "apply_update", side_effect=fail_after_rollback),
              mock.patch.object(SERVICE.HOST, "current_core", return_value={"state": "running", "health": "healthy"})):
            _, launch = self.service.apply(planned["planId"])
            launch()
            job = self.wait_for_job()
        self.assertEqual(job["state"], "rolled-back")
        self.assertEqual(job["message"], "The previous Orbis release was restored.")

    def test_aborted_update_reports_safe_version_reason_without_internal_error(self):
        planned = self.service.plan(TARGET["tag"])
        failure = {"failureStage": "pulled", "failureCode": "controller-preservation-unsupported", "failureType": "ValueError"}

        def reject_release(root, current, target, context, snapshot, **kwargs):
            SERVICE.write_private(SERVICE.UPDATE.journal_path(snapshot), {"stage": "aborted", **failure})
            raise RuntimeError("SECRET_MARKER /private/password.env")

        with (mock.patch.object(SERVICE.UPDATE, "apply_update", side_effect=reject_release),
              mock.patch.object(SERVICE.HOST, "current_core", return_value={"state": "running", "health": "healthy"})):
            _, launch = self.service.apply(planned["planId"])
            launch()
            job = self.wait_for_job()
        self.assertEqual(job["state"], "failed")
        self.assertTrue(job["maintenanceSettled"])
        self.assertIn(SERVICE.UPDATE.FAILURE_MESSAGES["controller-preservation-unsupported"], job["message"])
        self.assertIn("The update stopped before restarting Orbis.", job["message"])
        self.assertNotIn("SECRET_MARKER", json.dumps(job))
        self.assertEqual({key: job[key] for key in failure}, failure)

    def test_plan_expires_and_state_directory_must_be_private(self):
        planned = self.service.plan(TARGET["tag"])
        path = self.state / f"plan-{planned['planId']}.json"
        record = SERVICE.read_private(path)
        record["createdAt"] -= SERVICE.PLAN_TTL_SECONDS + 1
        SERVICE.write_private(path, record)
        with self.assertRaisesRegex(ValueError, "expired"):
            self.service.apply(planned["planId"])
        self.state.chmod(0o755)
        with self.assertRaisesRegex(ValueError, "private"):
            SERVICE.HostService(self.root, "test-daemon", self.snapshots, self.state)

    def test_core_review_rejects_clock_rollback_and_nonfinite_creation_times(self):
        planned = self.service.plan(TARGET["tag"])
        file = self.state / f"plan-{planned['planId']}.json"
        record = SERVICE.read_private(file)
        created = record["createdAt"]
        for timestamp in (created + 60, float("nan"), float("inf")):
            with self.subTest(timestamp=timestamp):
                SERVICE.write_private(file, {**record, "createdAt": timestamp})
                with mock.patch.object(SERVICE.time, "time", return_value=created):
                    with self.assertRaisesRegex(ValueError, "expired"):
                        self.service._read_plan(planned["planId"])
                self.assertIsNone(SERVICE.read_private(self.service.job_file))

    def test_package_review_rejects_clock_rollback_before_dispatching_a_worker(self):
        simulation = {"selected": [{"name": "base-files"}], "operations": []}
        with mock.patch.object(SERVICE.PACKAGES, "simulate_upgrades", return_value=simulation), mock.patch.object(
            self.service, "start_package_worker"
        ) as worker:
            planned = self.service.package_plan(["base-files"])
            file = self.state / f"package-plan-{planned['planId']}.json"
            record = SERVICE.read_private(file)
            created = record["createdAt"]
            for timestamp in (created + 60, float("nan"), float("inf")):
                with self.subTest(timestamp=timestamp):
                    SERVICE.write_private(file, {**record, "createdAt": timestamp})
                    with mock.patch.object(SERVICE.time, "time", return_value=created):
                        with self.assertRaisesRegex(ValueError, "expired"):
                            self.service.package_apply(planned["planId"])
                    worker.assert_not_called()
                    self.assertIsNone(SERVICE.read_private(self.service.package_job_file))

    def test_snapshot_failure_keeps_safe_diagnostics_after_rollback(self):
        planned = self.service.plan(TARGET["tag"])
        failure = {"failureStage": "snapshotting", "failureCode": "snapshot-source-changed", "failureType": "SnapshotError"}

        def fail_after_rollback(root, current, target, context, snapshot, *, controller_state_dir, **kwargs):
            self.assertEqual(controller_state_dir, self.service.state_dir)
            SERVICE.write_private(SERVICE.UPDATE.journal_path(snapshot), {"stage": "rolled-back", **failure})
            raise RuntimeError("SECRET_MARKER /private/password.env")

        with (mock.patch.object(SERVICE.UPDATE, "apply_update", side_effect=fail_after_rollback),
              mock.patch.object(SERVICE.HOST, "current_core", return_value={"state": "running", "health": "healthy"})):
            _, launch = self.service.apply(planned["planId"])
            launch()
            job = self.wait_for_job()
        self.assertEqual(job["state"], "rolled-back")
        self.assertEqual({key: job[key] for key in failure}, failure)
        self.assertEqual(job["message"], "Installation files changed while the backup was being copied. The previous Orbis release was restored.")
        self.assertNotIn("SECRET_MARKER", json.dumps(job))
        with mock.patch.object(SERVICE.HOST, "saved_state", return_value=None), mock.patch.object(SERVICE.HOST, "current_core", return_value={}):
            public = self.service.status()["job"]
        self.assertEqual({key: public[key] for key in failure}, failure)
        self.assertNotIn("snapshot", public)
        self.assertNotIn("SECRET_MARKER", json.dumps(public))

    def test_status_exposes_only_valid_download_progress_from_the_journal(self):
        snapshot = self.snapshots / 'download-status'
        job = {'id': str(uuid.uuid4()), 'state': 'running', 'snapshot': str(snapshot)}
        SERVICE.write_private(self.service.job_file, job)
        progress = {'schema': SERVICE.UPDATE.DOWNLOAD_SCHEMA, 'phase': 'downloading', 'currentBytes': 5,
                    'totalBytes': 10, 'totalKnown': True, 'alreadyCached': False,
                    'layersComplete': 0, 'layersTotal': 1, 'updatedAt': time.time()}
        with mock.patch.object(SERVICE.HOST, 'saved_state', return_value=None), mock.patch.object(SERVICE.HOST, 'current_core', return_value={}):
            for value, expected in [(progress, progress), ({**progress, 'private': 'secret'}, None),
                                    ({**progress, 'totalBytes': 1}, None), (None, None)]:
                with self.subTest(value=value):
                    journal = {'stage': 'downloading'}
                    if value is not None:
                        journal['download'] = value
                    SERVICE.write_private(SERVICE.UPDATE.journal_path(snapshot), journal)
                    public = self.service.status()['job']
                    self.assertEqual(public.get('download'), expected)
                    self.assertEqual(public['phase'], 'downloading')
                    self.assertNotIn('secret', json.dumps(public))

    def test_malformed_failure_metadata_is_not_returned_to_the_browser(self):
        cases = (
            {"failureStage": ["snapshotting"], "failureCode": "snapshot-copy-failed", "failureType": "SnapshotError"},
            {"failureStage": "snapshotting", "failureCode": "SECRET_MARKER", "failureType": "RuntimeError"},
            {"failureStage": "snapshotting", "failureCode": "snapshot-copy-failed", "failureType": ["RuntimeError"]},
            {"failureStage": "snapshotting", "failureCode": "snapshot-copy-failed", "failureType": "SECRET_MARKER"},
        )
        for failure in cases:
            with self.subTest(failure=failure):
                self.assertEqual(SERVICE.UPDATE.safe_failure(failure), {})
                self.assertEqual(SERVICE.UPDATE.failure_message(failure), "")

    def test_read_only_core_progress_uses_protected_files_without_docker_or_health_queries(self):
        @contextmanager
        def private_fixture_directory(path):
            descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
            try:
                yield descriptor
            finally:
                os.close(descriptor)
        identifier = str(uuid.uuid4())
        snapshot = self.snapshots / f"orbis-{TARGET['tag']}-{identifier}"
        job = {'schema': 'orbis.host-service-job.v1', 'id': identifier, 'state': 'running',
               'snapshot': str(snapshot), 'targetTag': TARGET['tag'], 'current': CURRENT, 'target': TARGET,
               'message': 'PRIVATE_FIXTURE', 'credentials': 'PRIVATE_FIXTURE'}
        journal = {'schema': SERVICE.UPDATE.JOURNAL_SCHEMA, 'root': str(self.root), 'snapshot': str(snapshot),
                   'dockerContext': 'test-daemon', 'previousDigest': CURRENT['digest'], 'targetDigest': TARGET['digest'],
                   'stage': 'staged', 'progressPhase': 'verifying'}
        with mock.patch.object(SERVICE.HOST.AUTHORITY, 'protected_directory', side_effect=private_fixture_directory), \
                mock.patch.object(SERVICE.HOST.AUTHORITY, 'OWNER', os.geteuid()), \
                mock.patch.object(SERVICE.HOST, 'docker', side_effect=AssertionError('No Docker query permitted')), \
                mock.patch.object(SERVICE.HOST, 'current_core', side_effect=AssertionError('No health query permitted')):
            self.assertEqual(self.service.core_operation_progress(), {'version': 1, 'job': None})
            SERVICE.write_private(self.service.job_file, job)
            self.assertEqual(self.service.core_operation_progress()['job']['phase'], 'preparing')
            for stage, explicit, phase in [('staged', 'restarting', 'restarting'), ('staged', 'starting', 'starting'),
                                          ('staged', 'verifying', 'verifying'), ('preparing', None, 'preparing'),
                                          ('downloading', None, 'downloading'), ('snapshot-ready', None, 'installing'),
                                          ('rolling-back', None, 'recovering'), ('complete', None, 'verifying')]:
                journal.update(stage=stage, progressPhase=explicit)
                SERVICE.UPDATE.write_journal(snapshot, journal)
                expected = {'version': 1, 'job': {'id': identifier, 'state': 'running', 'targetTag': TARGET['tag'], 'phase': phase}}
                self.assertEqual(self.service.core_operation_progress(), expected)
                self.assertEqual(self.service.core_operation_progress(), expected)
                self.assertNotIn('PRIVATE_FIXTURE', json.dumps(expected))
            SERVICE.write_private(self.service.job_file, {**job, 'state': 'interrupted'})
            journal.update(stage='staged', progressPhase='restarting', failureStage='staged',
                           failureCode='update-step-failed', failureType='PermissionError')
            SERVICE.UPDATE.write_journal(snapshot, journal)
            plain = self.service.core_operation_progress()
            self.assertNotIn('issue', plain['job'])
            details = self.service.interruption_details(plain)
            self.assertEqual(details['job']['phase'], 'restarting')
            self.assertEqual(details['job']['issue'], 'permission-denied')
            self.assertNotIn('PRIVATE_FIXTURE', json.dumps(details))
            self.assertEqual(self.service.interruption_details({'job': {**plain['job'], 'id': 'other'}})['job'].get('issue'), None)
            journal['snapshot'] = str(self.snapshots / 'other')
            SERVICE.UPDATE.write_journal(snapshot, journal)
            with self.assertRaises(ValueError):
                self.service.core_operation_progress()
            SERVICE.write_private(self.service.job_file, {**job, 'id': 'not-a-job'})
            with self.assertRaises(ValueError):
                self.service.core_operation_progress()
            SERVICE.write_private(self.service.job_file, job)
            self.service.job_file.chmod(0o644)
            with self.assertRaises(ValueError):
                self.service.core_operation_progress()

    def test_core_progress_reopens_a_job_replaced_during_a_protected_read(self):
        @contextmanager
        def private_fixture_directory(path):
            descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
            try:
                yield descriptor
            finally:
                os.close(descriptor)

        identifier = str(uuid.uuid4())
        snapshot = self.snapshots / f"orbis-{TARGET['tag']}-{identifier}"
        job = {'schema': 'orbis.host-service-job.v1', 'id': identifier, 'state': 'running',
               'snapshot': str(snapshot), 'targetTag': TARGET['tag'], 'current': CURRENT, 'target': TARGET}
        SERVICE.write_private(self.service.job_file, job)
        original = SERVICE.HOST.AUTHORITY.protected_file
        replaced = False

        @contextmanager
        def replace_before_seal(directory, name, maximum):
            nonlocal replaced
            with original(directory, name, maximum) as body:
                if name == self.service.job_file.name and not replaced:
                    replaced = True
                    SERVICE.write_private(self.service.job_file, {**job, 'state': 'recovering'})
                yield body

        with mock.patch.object(SERVICE.HOST.AUTHORITY, 'protected_directory', side_effect=private_fixture_directory), \
                mock.patch.object(SERVICE.HOST.AUTHORITY, 'OWNER', os.geteuid()), \
                mock.patch.object(SERVICE.HOST.AUTHORITY, 'protected_file', side_effect=replace_before_seal):
            response = self.service.core_operation_progress()
        self.assertTrue(replaced)
        self.assertEqual(response, {'version': 1, 'job': {'id': identifier, 'targetTag': TARGET['tag'],
                                                         'state': 'recovering', 'phase': 'recovering'}})

    def test_status_reads_durable_startup_progress_only_for_the_matching_active_transaction(self):
        identifier = str(uuid.uuid4())
        snapshot = self.snapshots / f"orbis-{TARGET['tag']}-{identifier}"
        job = {'id': identifier, 'state': 'running', 'snapshot': str(snapshot), 'targetTag': TARGET['tag'],
               'current': CURRENT, 'target': TARGET}
        journal = {'schema': SERVICE.UPDATE.JOURNAL_SCHEMA, 'root': str(self.root), 'snapshot': str(snapshot),
                   'dockerContext': 'test-daemon', 'previousDigest': CURRENT['digest'], 'targetDigest': TARGET['digest'],
                   'stage': 'staged', 'progressPhase': 'restarting'}
        SERVICE.write_private(self.service.job_file, job)
        with mock.patch.object(SERVICE.HOST, 'saved_state', return_value=None), \
                mock.patch.object(SERVICE.HOST, 'current_core', return_value={}):
            for phase in ('restarting', 'starting', 'verifying'):
                journal['progressPhase'] = phase
                SERVICE.UPDATE.write_journal(snapshot, journal)
                for _ in range(2):
                    public = self.service.status()['job']
                    self.assertEqual(public['phase'], phase)
                    self.assertEqual(json.loads(SERVICE.UPDATE.journal_path(snapshot).read_text())['stage'], 'staged')
                    self.assertNotIn('snapshot', public)
                    self.assertNotIn('root', public)
            for change in ({'progressPhase': 'SECRET_MARKER'}, {'progressPhase': ['verifying']},
                           {'stage': 'rolling-back'}, {'stage': 'complete'}, {'root': '/other'},
                           {'snapshot': str(self.snapshots / 'other')}, {'dockerContext': 'other'},
                           {'previousDigest': TARGET['digest']}, {'targetDigest': CURRENT['digest']},
                           {'schema': 'other'}):
                with self.subTest(change=change):
                    altered = {**journal, **change}
                    SERVICE.UPDATE.write_journal(snapshot, altered)
                    public = self.service.status()['job']
                    self.assertNotIn(public['phase'], ('restarting', 'starting', 'verifying'))
                    self.assertNotIn('SECRET_MARKER', json.dumps(public))
            for change in ({'id': str(uuid.uuid4())}, {'targetTag': CURRENT['tag']}, {'current': None},
                           {'state': 'complete'}, {'state': 'interrupted'}, {'state': 'recovering'}):
                with self.subTest(job_change=change):
                    self.assertIsNone(self.service.update_progress_phase({**job, **change}, journal))

    def test_failed_update_exposes_aborted_only_from_matching_protected_records(self):
        @contextmanager
        def private_fixture_directory(path):
            descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
            try:
                yield descriptor
            finally:
                os.close(descriptor)

        identifier = str(uuid.uuid4())
        snapshot = self.snapshots / f"orbis-{TARGET['tag']}-{identifier}"
        job = {'schema': 'orbis.host-service-job.v1', 'id': identifier, 'state': 'failed',
               'snapshot': str(snapshot), 'targetTag': TARGET['tag'], 'current': CURRENT, 'target': TARGET}
        journal = {'schema': SERVICE.UPDATE.JOURNAL_SCHEMA, 'root': str(self.root), 'snapshot': str(snapshot),
                   'dockerContext': 'test-daemon', 'previousDigest': CURRENT['digest'], 'targetDigest': TARGET['digest'],
                   'stage': 'aborted'}
        SERVICE.write_private(self.service.job_file, job)
        SERVICE.UPDATE.write_journal(snapshot, journal)
        with mock.patch.object(SERVICE.HOST.AUTHORITY, 'protected_directory', side_effect=private_fixture_directory), \
                mock.patch.object(SERVICE.HOST.AUTHORITY, 'OWNER', os.geteuid()), \
                mock.patch.object(SERVICE.HOST, 'saved_state', return_value=None), \
                mock.patch.object(SERVICE.HOST, 'current_core', return_value={}):
            for _ in range(2):
                public = self.service.status()['job']
                self.assertEqual(public['phase'], 'aborted')
                self.assertEqual(public['state'], 'failed')
                self.assertNotIn('snapshot', public)
                self.assertNotIn('root', public)
            for change in ({'stage': 'staged'}, {'stage': 'rolled-back'}, {'schema': 'other'}, {'root': '/other'},
                           {'snapshot': str(self.snapshots / 'other')}, {'dockerContext': 'other'},
                           {'previousDigest': TARGET['digest']}, {'targetDigest': CURRENT['digest']}):
                with self.subTest(journal_change=change):
                    SERVICE.UPDATE.write_journal(snapshot, {**journal, **change})
                    self.assertIsNone(self.service.status()['job']['phase'])
            SERVICE.UPDATE.write_journal(snapshot, journal)
            for change in ({'id': str(uuid.uuid4())}, {'schema': 'other'}, {'targetTag': CURRENT['tag']},
                           {'snapshot': str(self.snapshots / 'other')}, {'current': None},
                           {'state': 'running'}, {'state': 'complete'}, {'state': 'interrupted'}):
                with self.subTest(job_change=change):
                    self.assertIsNone(self.service.aborted_update_phase({**job, **change}))
            with mock.patch.object(self.service, 'read_core_operation_record', side_effect=[{**job, 'finishedAt': 1}, journal]):
                self.assertIsNone(self.service.aborted_update_phase(job))
            for file in (self.service.job_file, SERVICE.UPDATE.journal_path(snapshot)):
                file.chmod(0o644)
                try:
                    self.assertIsNone(self.service.aborted_update_phase(job))
                finally:
                    file.chmod(0o600)
            with mock.patch.object(SERVICE.HOST.AUTHORITY, 'protected_directory', side_effect=ValueError('PRIVATE_FIXTURE')):
                self.assertIsNone(self.service.status()['job']['phase'])
            SERVICE.UPDATE.journal_path(snapshot).unlink()
            self.assertIsNone(self.service.status()['job']['phase'])

    def test_interrupted_update_can_recover_the_recorded_transaction(self):
        planned = self.service.plan(TARGET["tag"])
        job = {
            "schema": "orbis.host-service-job.v1",
            "id": planned["planId"],
            "state": "interrupted",
            "targetTag": TARGET["tag"],
            "startedAt": time.time(),
            "snapshot": str(self.snapshots / f"orbis-{TARGET['tag']}-{planned['planId']}"),
            "current": CURRENT,
            "target": TARGET,
        }
        SERVICE.write_private(self.service.job_file, job)
        with self.assertRaisesRegex(ValueError, "resolve the previous host update"):
            self.service.plan(TARGET["tag"])
        with (mock.patch.object(SERVICE.UPDATE, "read_journal", return_value={"stage": "staged"}),
              mock.patch.object(SERVICE.UPDATE, "recover", return_value={"result": "rolled-back"}) as recover,
              mock.patch.object(SERVICE.HOST, "current_core", return_value={"state": "running", "health": "healthy"})):
            accepted, launch = self.service.recover(planned["planId"])
            self.assertEqual(accepted["state"], "recovering")
            launch()
            result = self.wait_for_job()
        self.assertEqual(result["state"], "rolled-back")
        self.assertTrue(result["maintenanceSettled"])
        self.assertEqual(recover.call_args.args[4], Path(job["snapshot"]))
        self.assertEqual(recover.call_args.kwargs["controller_state_dir"], self.state)

    def test_interrupted_update_recovery_completes_channel_change_when_healthy(self):
        planned = self.service.plan(TARGET["tag"])
        job = {
            "schema": "orbis.host-service-job.v1",
            "id": planned["planId"],
            "state": "interrupted",
            "targetTag": TARGET["tag"],
            "startedAt": time.time(),
            "snapshot": str(self.snapshots / f"orbis-{TARGET['tag']}-{planned['planId']}"),
            "current": CURRENT,
            "target": TARGET,
        }
        SERVICE.write_private(self.service.job_file, job)
        with mock.patch.object(SERVICE.UPDATE, "read_journal", return_value={"stage": "staged"}), mock.patch.object(
            SERVICE.UPDATE, "recover", return_value={"result": "healthy"}
        ) as recover, mock.patch.object(self.service, "complete_channel_change") as complete_channel_change:
            accepted, launch = self.service.recover(planned["planId"])
            self.assertEqual(accepted["state"], "recovering")
            launch()
            result = self.wait_for_job()
        self.assertEqual(result["state"], "complete")
        self.assertEqual(recover.call_args.args[4], Path(job["snapshot"]))
        self.assertEqual(recover.call_args.kwargs["controller_state_dir"], self.state)
        complete_channel_change.assert_called_once()

    def test_status_reconciles_completed_transaction_after_service_restart(self):
        planned = self.service.plan(TARGET["tag"])
        snapshot = self.snapshots / f"orbis-{TARGET['tag']}-{planned['planId']}"
        SERVICE.write_private(
            self.service.job_file,
            {
                "schema": "orbis.host-service-job.v1",
                "id": planned["planId"],
                "state": "running",
                "targetTag": TARGET["tag"],
                "startedAt": time.time(),
                "snapshot": str(snapshot),
                "current": CURRENT,
                "target": TARGET,
            },
        )
        restarted = SERVICE.HostService(self.root, "test-daemon", self.snapshots, self.state)
        saved = {
            "tag": TARGET["tag"],
            "digest": TARGET["digest"],
            "root": str(self.root),
            "dockerContext": "test-daemon",
            "files": {
                name: SERVICE.HOST.file_digest(self.root / name)
                for name in ("docker-compose.yml", ".env", "user-config/tipi-compose.yml", "orbis-compose.yml")
            },
        }
        with mock.patch.object(SERVICE.HOST, "saved_state", return_value=saved), mock.patch.object(
            SERVICE.HOST,
            "current_core",
            return_value={"state": "running", "health": "healthy", "image": f"{TARGET['image']}@{TARGET['digest']}"},
        ), mock.patch.object(SERVICE, "read_private", wraps=SERVICE.read_private) as read:
            SERVICE.write_private(SERVICE.UPDATE.journal_path(snapshot), {"stage": "complete"})
            status = restarted.status()
        self.assertTrue(read.called)
        self.assertEqual(status["job"]["state"], "complete")
        self.assertTrue(status["imageMatches"])

    def test_http_only_accepts_fixed_paths_and_one_tag_field(self):
        socket_path = Path(self.temp.name) / "service.sock"
        server = SERVICE.UnixHTTPServer(str(socket_path), SERVICE.Handler)
        server.service = self.service
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def request(method: str, path: str, data: dict | None = None, *, host="localhost", content_type=None):
            body = json.dumps(data).encode() if data is not None else b""
            client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            client.connect(str(socket_path))
            mime = f"Content-Type: {content_type}\r\n" if content_type else ""
            message = f"{method} {path} HTTP/1.0\r\nHost: {host}\r\n{mime}Content-Length: {len(body)}\r\n\r\n".encode() + body
            client.sendall(message)
            result = bytearray()
            while block := client.recv(4096):
                result.extend(block)
            client.close()
            header, payload = bytes(result).split(b"\r\n\r\n", 1)
            return int(header.split(b" ")[1]), json.loads(payload)

        self.assertEqual(request("GET", "/v1/unknown")[0], 404)
        attest_path = "/v1/ingress/attest"
        attest_request = {"source": "172.20.1.1", "sourcePort": 53781, "destination": "172.20.1.2", "destinationPort": 3000}
        send_attestation = lambda: request("POST", attest_path, attest_request, host="orbis", content_type="application/json")
        with mock.patch.object(SERVICE, 'trusted_capture_peer', return_value=False):
            self.assertEqual(send_attestation()[0], 403)
        with mock.patch.object(SERVICE, 'trusted_capture_peer', return_value=True), \
                mock.patch.object(SERVICE.DISCOVERY, 'ingress_attest_connection', return_value=True) as attest:
            self.assertEqual(request("POST", attest_path, attest_request)[0], 400)
            self.assertEqual(request("GET", attest_path)[0], 404)
            self.assertEqual(send_attestation(), (200, {"version": 1, "verified": True}))
            attest.assert_called_once_with(self.root, self.service.context, attest_request)
        progress_job = {'id': str(uuid.uuid4()), 'state': 'running', 'targetTag': TARGET['tag'], 'phase': 'starting'}
        update_progress = {'version': 1, 'job': progress_job}
        for version, phase in ((1, 'restarting'), (2, 'starting')):
            path = f'/v{version}/core-operation/progress'
            with mock.patch.object(SERVICE, 'trusted_capture_peer', return_value=False):
                self.assertEqual(request('GET', path)[0], 403)
            with mock.patch.object(SERVICE, 'trusted_capture_peer', return_value=True), \
                    mock.patch.object(self.service, 'core_operation_progress', return_value=update_progress) as progress:
                self.assertEqual(request('GET', path), (200, {**update_progress, 'job': {**progress_job, 'phase': phase}}))
                self.assertEqual(request('POST', path, {})[0], 404)
                progress.assert_called_once_with()
        with mock.patch.object(SERVICE, 'trusted_capture_peer', return_value=True), \
                mock.patch.object(self.service, 'core_operation_progress', side_effect=ValueError('PRIVATE_FIXTURE')):
            status, body = request('GET', '/v1/core-operation/progress')
            self.assertEqual(status, 503)
            self.assertNotIn('PRIVATE_FIXTURE', json.dumps(body))
        with mock.patch.object(self.service.drives, "read", return_value={"available": False, "reason": "Collecting drive health readings."}) as drives, \
             mock.patch.object(self.service.drives, "start_test", return_value={"accepted": True}) as start_test:
            self.assertEqual(request("GET", "/v1/drives")[1]["reason"], "Collecting drive health readings.")
            self.assertEqual(request("GET", "/v1/drives?path=/etc/shadow")[0], 404)
            self.assertEqual(request("POST", "/v1/drives/test", {"id": "drive:" + "a" * 24, "kind": "short", "command": "shell"})[0], 409)
            self.assertEqual(request("POST", "/v1/drives/test", {"id": "drive:" + "a" * 24, "kind": "short"})[0], 202)
            drives.assert_called_once_with()
            start_test.assert_called_once_with("drive:" + "a" * 24, "short")
        with mock.patch.object(SERVICE.SENSORS, "read", return_value={"available": False, "reason": "Collecting sensor readings."}) as sensors:
            self.assertEqual(request("GET", "/v1/sensors")[1]["reason"], "Collecting sensor readings.")
            self.assertEqual(request("GET", "/v1/sensors?path=/etc/shadow")[0], 404)
            self.assertEqual(request("POST", "/v1/sensors", {"command": "probe"})[0], 404)
            sensors.assert_called_once_with()
        with mock.patch.object(SERVICE.PROCESSES, "read", return_value={"available": False, "reason": "Collecting process readings."}) as processes:
            self.assertEqual(request("GET", "/v1/processes")[1]["reason"], "Collecting process readings.")
            self.assertEqual(request("GET", "/v1/processes?pid=1")[0], 404)
            self.assertEqual(request("POST", "/v1/processes", {"signal": 9})[0], 404)
            processes.assert_called_once_with()
        with mock.patch.object(SERVICE.TELEMETRY, "read", return_value={"available": False, "reason": "Collecting host readings."}) as telemetry:
            self.assertEqual(request("GET", "/v1/telemetry")[1]["reason"], "Collecting host readings.")
            self.assertEqual(request("GET", "/v1/telemetry?path=/etc/shadow")[0], 404)
            self.assertEqual(request("POST", "/v1/telemetry", {"command": "probe"})[0], 404)
            telemetry.assert_called_once_with()
        self.assertEqual(request("POST", "/v1/plan", {"tag": TARGET["tag"], "command": "rm"})[0], 409)
        status, result = request("POST", "/v1/plan", {"tag": TARGET["tag"]})
        self.assertEqual(status, 200)
        self.assertEqual(result["targetTag"], TARGET["tag"])
        self.assertEqual(request("GET", "/v1/packages/job")[1]["job"], None)
        with mock.patch.object(self.service, "package_setup", return_value={"jobId": "fixture"}) as setup:
            self.assertEqual(request("POST", "/v1/packages/setup", {"command": "shell"})[0], 409)
            self.assertEqual(request("POST", "/v1/packages/setup", {})[0], 202)
            setup.assert_called_once_with()
        self.assertEqual(request("POST", "/v1/packages/plan", {"names": ["base-files:arm64"], "command": "shell"})[0], 409)
        with mock.patch.object(self.service, "package_plan", return_value={"planId": "fixture"}) as package_plan, mock.patch.object(
            self.service, "package_apply", return_value={"jobId": "fixture", "state": "queued"}
        ) as package_apply:
            self.assertEqual(request("POST", "/v1/packages/plan", {"names": ["base-files:arm64"]})[1]["planId"], "fixture")
            self.assertEqual(request("POST", "/v1/packages/apply", {"planId": "fixture"})[0], 202)
        package_plan.assert_called_once_with(["base-files:arm64"])
        package_apply.assert_called_once_with("fixture")
        launch = mock.Mock()
        with mock.patch.object(self.service, "restart_status", return_value={"available": True, "job": None}), mock.patch.object(
            self.service, "restart_plan", return_value={"planId": "fixture", "expiresAt": 123, "rebootRequired": False}
        ) as restart_plan, mock.patch.object(self.service, "restart_apply", return_value=({"jobId": "fixture", "state": "restarting"}, launch)) as restart_apply:
            self.assertTrue(request("GET", "/v1/restart")[1]["available"])
            self.assertEqual(request("POST", "/v1/restart/plan", {"command": "shell"})[0], 409)
            self.assertEqual(request("POST", "/v1/restart/apply", {"planId": "fixture", "args": ["--force"]})[0], 409)
            self.assertEqual(request("POST", "/v1/restart/plan", {})[1]["planId"], "fixture")
            self.assertEqual(request("POST", "/v1/restart/apply", {"planId": "fixture"})[0], 202)
        restart_plan.assert_called_once_with()
        restart_apply.assert_called_once_with("fixture")
        launch.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()


class SentinelBootTests(unittest.TestCase):
    def test_legacy_update_keys_cannot_start_recovery(self):
        handler = object.__new__(SERVICE.Handler)
        handler.path = "/v1/sentinel/update-key"
        handler.server = mock.Mock()
        handler.server.service.credentials_only = False
        handler.send_json = mock.Mock()
        handler.do_POST()
        handler.send_json.assert_called_once_with(404, {"error": "not found"})
        handler.server.service.recover.assert_not_called()

    def test_boot_priority_unit_matches_recovery_pin(self):
        admission = SERVICE.load_script('orbis-host-recovery-admission.py', 'test_unit_pin')
        unit = Path(__file__).resolve().parents[1] / 'packaging/systemd/orbis-host.service'
        self.assertEqual(SERVICE.hashlib.sha256(unit.read_bytes()).hexdigest(), admission.HOST_UNIT_SHA256)
