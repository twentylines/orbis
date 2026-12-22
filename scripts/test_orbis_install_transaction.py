import copy
import importlib.util
import json
import os
import shutil
import tempfile
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock


SPEC = importlib.util.spec_from_file_location("installation_transaction", Path(__file__).with_name("orbis-install-transaction.py"))
assert SPEC and SPEC.loader
TX = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TX)
FIXTURES = TX.APPS.load_script("test_orbis_install_storage.py", "transaction_storage_fixtures")
identifier = FIXTURES.FIXTURES.identifier


class Interrupted(BaseException):
    pass


class Docker(FIXTURES.Docker):
    def __init__(self, root):
        super().__init__(root)
        self.controller_policy = {"Name": "unless-stopped", "MaximumRetryCount": 0}
        self.services = {}
        for name in ("runtipi-db", "runtipi-queue", "runtipi-reverse-proxy"):
            self.services[identifier(name)] = {
                "id": identifier(name), "name": "/" + name, "imageId": "sha256:" + "b" * 64,
                "image": "example/fixture:1", "autoRemove": False, "stopTimeout": 60,
                "labels": {"com.docker.compose.project": "runtipi", "com.docker.compose.service": name, "com.docker.compose.project.working_dir": str(root)},
                "mounts": [], "state": "running", "restartPolicy": {"Name": "unless-stopped", "MaximumRetryCount": 0},
            }

    def containers(self):
        rows = super().containers()
        for item in self.services.values():
            rows.append({"id": item["id"], "name": item["name"][1:], "image": item["image"], "project": "runtipi", "service": item["name"][1:], "workingDir": str(self.root), "managed": item["labels"].get("runtipi.managed", ""), "appUrn": "", "state": item["state"], "publishedPorts": ""})
        return rows

    def app(self, key):
        if key in self.services:
            return copy.deepcopy(self.services[key])
        value = super().app(key)
        if key == self.controller_id:
            value["labels"].update({"com.docker.compose.service": "runtipi", "com.docker.compose.project.working_dir": str(self.root)})
        return value

    def _object(self, arguments):
        if arguments[-2] == "{{json .State}}":
            return {"Status": self.controller_state, "Health": {"Status": self.controller_health}}
        return super()._object(arguments)

    def change(self, arguments, timeout=90):
        self.calls.append((arguments, timeout))
        if self.fail:
            self.fail(arguments)
        key = arguments[-1]
        value = self.services.get(key, self.apps.get(key))
        if arguments[0] == "update":
            name, _, retry = arguments[2].partition(":")
            policy = {"Name": name, "MaximumRetryCount": int(retry or "0")}
            if key == self.controller_id:
                self.controller_policy = policy
            else:
                value["restartPolicy"] = policy
        elif key == self.controller_id:
            self.controller_state = "running" if arguments[0] == "start" else "exited"
        else:
            value["state"] = "running" if arguments[0] == "start" else "exited"


class TransactionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.parent = Path(self.temp.name).resolve()
        state = mock.patch.object(TX.APPS.HOST.AUTHORITY.LAYOUT, 'STATE_ROOT', self.parent / 'state')
        state.start()
        self.addCleanup(state.stop)
        self.root = self.parent / "install"
        self.root.mkdir()
        for name in (".env", "docker-compose.yml"):
            (self.root / name).write_text("private-value-not-for-output")
        (self.root / "apps").mkdir()
        for index in range(3):
            (self.root / "app-data" / f"app-{index}").mkdir(parents=True)
        self.private = self.parent / "private"
        self.private.mkdir(mode=0o700)
        self.journal = self.private / "install.json"
        self.bundle = self.private / "backup"
        self.docker = Docker(self.root)
        self.original = self.states()
        runtime = mock.patch.object(TX.RESTORE, "runtime")
        runtime.start()
        self.addCleanup(runtime.stop)

    def states(self):
        return {row["id"]: (row["state"], self.docker.app(row["id"])["restartPolicy"]) for row in self.docker.containers()}

    def review(self):
        return TX.review(self.root, self.docker, self.bundle, self.journal)

    def prepare(self):
        value = self.review()
        record = {"schema": TX.SCHEMA, "id": "00000000-0000-4000-8000-000000000001", "stage": "quiescing", "review": value}
        TX.save(record)
        return record

    def quiesce(self):
        record = self.prepare()
        TX.quiesce(self.root, self.docker, record)
        return record

    def recover(self):
        return TX.recover(self.root, self.docker, self.journal, host_writers_stopped=True)

    def interrupt_before_storage(self, *, scope="full"):
        if scope == TX.STORAGE.LIVE_PROXY_SCOPE:
            config = self.root / "traefik"
            config.mkdir()
            proxy = self.docker.services[identifier("runtipi-reverse-proxy")]
            proxy["mounts"] = [{"Type": "bind", "Source": str(config), "Destination": "/etc/traefik", "RW": True}]
        value = TX.review(self.root, self.docker, self.bundle, self.journal, scope=scope)
        def interrupt(phase):
            if phase == "snapshotting":
                raise Interrupted()
        with self.assertRaises(Interrupted):
            TX.checkpoint(self.root, self.docker, value, host_writers_stopped=True, progress=interrupt)
        return value

    def test_enablement_rollback_completes_a_checkpoint_with_no_first_manifest(self):
        value = self.interrupt_before_storage()
        self.bundle.mkdir(mode=0o700)
        pending = self.bundle / ".storage.json-interrupted"
        pending.write_bytes(b"partial manifest")
        pending.chmod(0o600)
        original_apps = copy.deepcopy(self.docker.apps)
        TX.complete_rollback_checkpoint(self.root, self.docker, self.journal, value)
        completed = TX.read_record(self.journal, self.root, self.docker)
        self.assertEqual(completed["stage"], "ready")
        manifest = TX.STORAGE.verified_manifest(self.bundle)
        self.assertEqual(manifest["plan"], value["storage"])
        self.assertEqual(completed["backupFingerprint"], TX.APPS.digest(manifest))
        retained = list(self.private.glob(".backup.interrupted-*/snapshot/.storage.json-interrupted"))
        self.assertEqual([item.read_bytes() for item in retained], [b"partial manifest"])
        self.assertEqual(self.docker.controller_state, "exited")
        self.assertEqual(self.docker.apps, original_apps)
        self.assertFalse(any(action[0] == "start" for action, _ in self.docker.calls))

    @unittest.skipUnless(sys.platform == "linux" and shutil.which("rsync"), "requires Linux rsync for filtered capture")
    def test_enablement_rollback_keeps_the_proxy_and_apps_running_while_finishing_capture(self):
        value = self.interrupt_before_storage(scope=TX.STORAGE.LIVE_PROXY_SCOPE)
        original_apps = copy.deepcopy(self.docker.apps)
        TX.complete_rollback_checkpoint(self.root, self.docker, self.journal, value)
        self.assertEqual(TX.read_record(self.journal, self.root, self.docker)["stage"], "ready")
        self.assertEqual(self.docker.services[identifier("runtipi-reverse-proxy")]["state"], "running")
        self.assertEqual(self.docker.apps, original_apps)
        self.assertFalse(any(action[0] == "start" for action, _ in self.docker.calls))

    def test_enablement_rollback_preserves_a_partial_copy_before_recapture(self):
        value = self.interrupt_before_storage()
        self.bundle.mkdir(mode=0o700)
        partial = {"schema": TX.STORAGE.SCHEMA, "plan": value["storage"], "stage": "copying", "copies": []}
        TX.APPS.write_journal(self.bundle / "storage.json", partial)
        (self.bundle / "resource-0000").write_bytes(b"unfinished")
        TX.complete_rollback_checkpoint(self.root, self.docker, self.journal, value)
        retained = list(self.private.glob(".backup.interrupted-*/snapshot"))
        self.assertEqual(len(retained), 1)
        self.assertEqual(json.loads((retained[0] / "storage.json").read_bytes()), partial)
        self.assertEqual((retained[0] / "resource-0000").read_bytes(), b"unfinished")
        self.assertEqual(TX.STORAGE.verified_manifest(self.bundle)["stage"], "complete")

    def test_enablement_rollback_adopts_the_completed_copy_after_a_lost_acknowledgement(self):
        value = self.interrupt_before_storage()
        TX.STORAGE.capture(self.root, self.docker, value["storage"], host_writers_stopped=True)
        manifest = (self.bundle / "storage.json").read_bytes()
        with mock.patch.object(TX.STORAGE, "capture", side_effect=AssertionError("Do not repeat a complete backup")):
            TX.complete_rollback_checkpoint(self.root, self.docker, self.journal, value)
        self.assertEqual((self.bundle / "storage.json").read_bytes(), manifest)
        self.assertEqual(TX.read_record(self.journal, self.root, self.docker)["stage"], "ready")
        self.assertEqual(list(self.private.glob(".backup.interrupted-*")), [])

    def test_enablement_rollback_cannot_move_an_unbound_partial_copy(self):
        value = self.interrupt_before_storage()
        self.bundle.mkdir(mode=0o700)
        manifest_path = self.bundle / "storage.json"
        TX.APPS.write_journal(manifest_path, {"schema": TX.STORAGE.SCHEMA, "plan": {}, "stage": "copying", "copies": []})
        before = manifest_path.read_bytes()
        with self.assertRaisesRegex(TX.TransactionError, "does not belong to this checkpoint"):
            TX.complete_rollback_checkpoint(self.root, self.docker, self.journal, value)
        self.assertEqual(manifest_path.read_bytes(), before)
        self.assertEqual(list(self.private.glob(".backup.interrupted-*")), [])
        self.assertEqual(TX.read_record(self.journal, self.root, self.docker)["stage"], "snapshotting")

    def no_backup_review(self):
        config = self.root / "traefik"
        config.mkdir(exist_ok=True)
        self.docker.services[identifier("runtipi-reverse-proxy")]["mounts"] = [
            {"Type": "bind", "Source": str(config), "Destination": "/etc/traefik", "RW": True}]
        return TX.review(self.root, self.docker, self.bundle, self.journal, scope=TX.STORAGE.LIVE_PROXY_SCOPE, backup=False)

    def test_brokerless_handoff_requires_verified_image_and_matching_compose(self):
        del self.docker.services[identifier('runtipi-queue')]
        original = self.docker._object
        labels = {}
        def inspect(arguments):
            if arguments[:2] == ['image', 'inspect']:
                return {'Id': arguments[-1], 'Config': {'Labels': labels}}
            return original(arguments)
        services = 'runtipi\nruntipi-db\nruntipi-reverse-proxy'
        with mock.patch.object(self.docker, '_object', side_effect=inspect), mock.patch.object(
                self.docker, '_read', create=True, return_value=services) as read:
            with self.assertRaisesRegex(TX.TransactionError, 'verified PostgreSQL'):
                self.no_backup_review()
            labels['io.orbis.queue.backend'] = TX.POSTGRES_QUEUE
            read.return_value += '\nruntipi-queue'
            with self.assertRaisesRegex(TX.TransactionError, 'disagree'):
                self.no_backup_review()
            read.return_value = services
            value = self.no_backup_review()
            self.assertEqual(value['queueBackend'], TX.POSTGRES_QUEUE)
            self.assertEqual(set(value['roles'].values()), {'controller', 'database'})
            self.assertTrue(TX.core_roles(value))
            record = TX.quiesce_without_backup(self.root, self.docker, value, host_writers_stopped=True)
            self.assertEqual(TX.read_no_backup_handoff(self.journal, self.root, self.docker), record)
            self.assertEqual(self.docker.services[identifier('runtipi-db')]['state'], 'exited')
            self.assertEqual(self.docker.services[identifier('runtipi-reverse-proxy')]['state'], 'running')

    def test_no_backup_handoff_never_copies_storage_and_cannot_be_legacy_recovery(self):
        with mock.patch.object(TX.STORAGE.SNAPSHOT, "preflight", side_effect=AssertionError("No backup sizing")):
            value = self.no_backup_review()
            original_apps = copy.deepcopy(self.docker.apps)
            self.assertEqual(value["storage"]["estimatedBytes"], 0)
            self.assertFalse(self.journal.exists())
            with mock.patch.object(TX.STORAGE, "capture", side_effect=AssertionError("No data copy")), mock.patch.object(TX.RESTORE, "runtime", side_effect=AssertionError("No restore runtime")):
                record = TX.quiesce_without_backup(self.root, self.docker, value, host_writers_stopped=True)
        self.assertFalse(self.bundle.exists())
        self.assertFalse(record["backupCreated"])
        self.assertEqual(TX.read_no_backup_handoff(self.journal, self.root, self.docker), record)
        with self.assertRaises(TX.TransactionError):
            TX.read_record(self.journal, self.root, self.docker)
        self.assertEqual(self.docker.services[identifier("runtipi-reverse-proxy")]["state"], "running")
        self.assertEqual(self.docker.apps, original_apps)
        self.assertEqual(self.docker.controller_state, "exited")

    def test_no_backup_policy_requires_explicit_confirmation_and_rejects_checkpoint_use(self):
        value = self.no_backup_review()
        with self.assertRaises(TX.TransactionError):
            TX.quiesce_without_backup(self.root, self.docker, value, host_writers_stopped=False)
        with self.assertRaises(TX.TransactionError):
            TX.checkpoint(self.root, self.docker, value, host_writers_stopped=True)
        self.assertFalse(self.journal.exists())
        self.assertEqual(self.docker.calls, [])
        with self.assertRaises(TX.TransactionError):
            TX.review(self.root, self.docker, self.bundle, self.journal, backup=False)

    def runtipi_configuration_fixture(self):
        plan = TX.APPS.HOST.PLAN
        current = {"schema": "orbis.release.v1", "image": plan.IMAGE, "tag": "v0.9.1",
                   "commit": "a" * 40, "digest": "sha256:" + "b" * 64, "runtipiCompatibility": "4.10.1",
                   "installationProtocol": plan.INSTALLATION_PROTOCOL}
        target = {**current, "tag": "v0.9.2-rc.1", "commit": "c" * 40, "digest": "sha256:" + "d" * 64,
                  "runtipiCompatibility": "4.12.0"}
        operation = "00000000-0000-4000-8000-000000000001"
        self.bundle = self.private / f"orbis-{target['tag']}-{operation}"
        self.journal = self.bundle.with_name(self.bundle.name + ".checkpoint.json")
        for folder in plan.PREFLIGHT.DATA_PATHS:
            (self.root / folder).mkdir(exist_ok=True)
        (self.root / "data/postgres").mkdir(parents=True)
        (self.root / "docker-compose.yml").write_text(json.dumps({"services": {
            "runtipi": {"image": "example/placeholder:1", "env_file": [".env"], "volumes": ["./.env:/data/.env"]},
            "runtipi-db": {"image": "postgres:14", "volumes": ["./data/postgres:/var/lib/postgresql/data"]},
            "runtipi-queue": {"image": "rabbitmq:4-alpine"},
            "runtipi-reverse-proxy": {"image": "traefik:v3.6"},
        }}))
        (self.root / ".env").write_text(f"ROOT_FOLDER_HOST='{self.root}'\nTIPI_VERSION='4.10.1'\nEXAMPLE=synthetic-fixture-value\n")
        (self.root / "VERSION").write_text("4.10.1\n")
        (self.root / "orbis-compose.yml").write_text(TX.APPS.HOST.STAGE.staged_content(current))
        approval = plan.review_412(self.root, current, target)
        binding = {"operationId": operation, "approvedReviewSha256": TX.APPS.digest(approval),
                   "sourceReceiptSha256": "e" * 64, "targetReceiptSha256": "f" * 64}
        return current, target, binding

    @unittest.skipUnless(shutil.which("docker"), "Docker Compose is unavailable")
    def test_runtipi_staging_keeps_a_reviewed_shared_root_unchanged(self):
        current, target, binding = self.runtipi_configuration_fixture()
        self.root.chmod(0o775)
        (self.root / "VERSION").chmod(0o664)
        originals = {name: (self.root / name).stat().st_mode for name in TX.RUNTIPI_CONFIGURATION_FILES}
        TX.checkpoint(self.root, self.docker, self.review(), host_writers_stopped=True)
        args = (self.root, self.docker, self.journal, current, target, binding)
        receipt = TX.prepare_runtipi_configuration(*args)
        layout = TX.APPS.HOST.AUTHORITY.LAYOUT
        with layout.R._reviewed_ancestry(self.root) as (ancestors, _):
            enrollment = {"plan": {"ancestry": ancestors}}
        folder = f".orbis-runtipi-412-{binding['operationId']}"
        with mock.patch.object(layout, "read", return_value=None) as read_layout:
            with self.assertRaisesRegex(TX.TransactionError, "root is not protected"):
                TX.verify_runtipi_configuration_staging(self.root, self.docker)
        read_layout.assert_called_once_with(self.root, self.docker.daemon_id, self.docker.context)
        original_replace = TX._replace_runtipi_configuration_file

        def interrupt_after_rename(*arguments):
            original_replace(*arguments)
            raise Interrupted()

        with mock.patch.object(layout, "read", return_value=enrollment), \
             mock.patch.object(layout, "namespace", return_value=self.private), \
             mock.patch.object(layout.R, "filesystem", side_effect=("installation", "other")):
            with self.assertRaisesRegex(TX.TransactionError, "on the installation filesystem"):
                TX.verify_runtipi_configuration_staging(self.root, self.docker)
        with mock.patch.object(layout, "read", return_value=enrollment), \
             mock.patch.object(layout, "namespace", return_value=self.private), \
             mock.patch.object(layout.R, "filesystem", return_value="same reviewed filesystem"):
            TX.verify_runtipi_configuration_staging(self.root, self.docker)
            with mock.patch.object(TX, "_replace_runtipi_configuration_file", side_effect=interrupt_after_rename):
                with self.assertRaises(Interrupted):
                    TX.stage_runtipi_configuration(*args)
            self.assertFalse((self.root / folder).exists())
            self.assertEqual((self.private / folder).stat().st_mode & 0o777, 0o700)
            self.assertEqual(TX.runtipi_configuration_recovery_state(*args),
                             {".env": "target", "VERSION": "source", "orbis-compose.yml": "source"})
            self.assertEqual(TX.stage_runtipi_configuration(*args), receipt)
            self.assertFalse((self.private / folder).exists())
            self.assertEqual(TX.runtipi_configuration_recovery_state(*args),
                             {name: "target" for name in TX.RUNTIPI_CONFIGURATION_FILES})
        self.assertEqual(self.root.stat().st_mode & 0o777, 0o775)
        self.assertEqual({name: (self.root / name).stat().st_mode for name in originals}, originals)

    @unittest.skipUnless(shutil.which("docker"), "Docker Compose is unavailable")
    def test_runtipi_pair_is_prepared_only_from_its_sealed_backup_and_reconciles_mixed_files(self):
        current, target, binding = self.runtipi_configuration_fixture()
        originals = {name: (self.root / name).read_bytes() for name in TX.RUNTIPI_CONFIGURATION_FILES}
        reviewed = self.review()
        TX.checkpoint(self.root, self.docker, reviewed, host_writers_stopped=True)
        self.docker.calls.clear()
        args = (self.root, self.docker, self.journal, current, target, binding)
        receipt = TX.prepare_runtipi_configuration(*args)
        self.assertEqual(TX.prepare_runtipi_configuration(*args), receipt)
        self.assertEqual(TX.read_record(self.journal, self.root, self.docker)["runtipiConfiguration"], receipt)
        self.assertNotIn("synthetic-fixture-value", self.journal.read_text())
        self.assertEqual({name: (self.root / name).read_bytes() for name in originals}, originals)
        self.assertEqual(self.docker.calls, [])
        with self.assertRaisesRegex(TX.TransactionError, "has changed"):
            TX.runtipi_configuration_recovery_state(*args[:-1], {**binding, "sourceReceiptSha256": "1" * 64})
        replace = TX._replace_runtipi_configuration_file

        def interrupt_after_rename(*arguments):
            replace(*arguments)
            raise Interrupted()

        with mock.patch.object(TX, "_replace_runtipi_configuration_file", side_effect=interrupt_after_rename):
            with self.assertRaises(Interrupted):
                TX.stage_runtipi_configuration(*args)
        self.assertEqual(TX.runtipi_configuration_recovery_state(*args),
                         {".env": "target", "VERSION": "source", "orbis-compose.yml": "source"})
        (self.root / "VERSION").write_text("unreviewed\n")
        with self.assertRaisesRegex(TX.TransactionError, "differs from both approved"):
            TX.runtipi_configuration_recovery_state(*args)
        with self.assertRaisesRegex(TX.TransactionError, "differs from both approved"):
            TX.stage_runtipi_configuration(*args)
        (self.root / "VERSION").write_bytes(originals["VERSION"])
        (self.root / ".env").write_bytes(originals[".env"])
        with self.assertRaisesRegex(TX.TransactionError, "recovery verifier is required"):
            TX.recover(self.root, self.docker, self.journal, host_writers_stopped=True)
        self.assertEqual(self.docker.calls, [])

    @unittest.skipUnless(shutil.which("docker"), "Docker Compose is unavailable")
    def test_runtipi_staging_resumes_private_partial_write_and_preserves_configuration_permissions(self):
        current, target, binding = self.runtipi_configuration_fixture()
        env = self.root / ".env"
        env.chmod(0o640)
        TX.checkpoint(self.root, self.docker, self.review(), host_writers_stopped=True)
        self.docker.calls.clear()
        args = (self.root, self.docker, self.journal, current, target, binding)
        receipt = TX.prepare_runtipi_configuration(*args)
        folder = self.root / f".orbis-runtipi-412-{binding['operationId']}"

        def interrupt_before_rename(directory, stage, name, source, expected, backup):
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=stage)
            with os.fdopen(fd, "wb") as stream:
                stream.write(expected[:6])
            raise Interrupted()

        with mock.patch.object(TX, "_replace_runtipi_configuration_file", side_effect=interrupt_before_rename):
            with self.assertRaises(Interrupted):
                TX.stage_runtipi_configuration(*args)
        partial = (folder / ".env").read_bytes()
        self.assertEqual(TX.runtipi_configuration_recovery_state(*args), {name: "source" for name in TX.RUNTIPI_CONFIGURATION_FILES})
        (folder / ".env").write_bytes(b"foreign content")
        for call in (TX.stage_runtipi_configuration, TX.runtipi_configuration_recovery_state):
            with self.assertRaisesRegex(TX.TransactionError, "unreviewed bytes"):
                call(*args)
        self.assertEqual((folder / ".env").read_bytes(), b"foreign content")
        (folder / ".env").write_bytes(partial)
        self.assertEqual(TX.stage_runtipi_configuration(*args), receipt)
        self.assertEqual(TX.stage_runtipi_configuration(*args), receipt)
        self.assertEqual(TX.runtipi_configuration_recovery_state(*args), {name: "target" for name in TX.RUNTIPI_CONFIGURATION_FILES})
        self.assertFalse(folder.exists())
        self.assertEqual(env.stat().st_mode & 0o777, 0o640)
        self.assertEqual(self.docker.calls, [])
        env.chmod(0o644)
        with self.assertRaisesRegex(TX.TransactionError, "unreviewed permissions or attributes"):
            TX.stage_runtipi_configuration(*args)
        env.chmod(0o640)
        with mock.patch.object(TX.APPS.HOST.PLAN, "compose_config", return_value={}):
            with self.assertRaisesRegex(TX.TransactionError, "Resolved Compose"):
                TX.stage_runtipi_configuration(*args)
        (self.root / "VERSION").write_text("4.10.1\n")
        for call in (TX.stage_runtipi_configuration, TX.runtipi_configuration_recovery_state):
            with self.assertRaisesRegex(TX.TransactionError, "out of order"):
                call(*args)

    @unittest.skipUnless(shutil.which("docker"), "Docker Compose is unavailable")
    def test_runtipi_startup_resume_requires_verifier_and_all_restored_files(self):
        current, target, binding = self.runtipi_configuration_fixture()
        originals = {name: (self.root / name).read_bytes() for name in TX.RUNTIPI_CONFIGURATION_FILES}
        TX.checkpoint(self.root, self.docker, self.review(), host_writers_stopped=True)
        args = (self.root, self.docker, self.journal, current, target, binding)
        TX.prepare_runtipi_configuration(*args)
        TX.stage_runtipi_configuration(*args)
        with self.assertRaisesRegex(TX.TransactionError, "not returned to original startup"):
            TX.verify_restored_runtipi_configuration(*args)
        with self.assertRaisesRegex(TX.TransactionError, "not been completely restored"):
            TX.verify_restored_runtipi_configuration(*args, reconstructed=True)
        # Model the already-restored journal selection. Actual rsync restore is
        # covered by the separate Linux test.
        record = TX.read_record(self.journal, self.root, self.docker)
        record["stage"] = "starting"
        TX.save(record)
        self.docker.calls.clear()

        def verifier():
            self.assertEqual(self.docker.calls, [])
            TX.verify_restored_runtipi_configuration(*args)

        with self.assertRaisesRegex(TX.TransactionError, "recovery verifier is required"):
            TX.finish_recovery(self.root, self.docker, self.journal)
        with self.assertRaisesRegex(TX.TransactionError, "not been completely restored"):
            TX.finish_recovery(self.root, self.docker, self.journal, before_originals_start=verifier)
        self.assertEqual(self.docker.calls, [])
        for name, content in originals.items():
            (self.root / name).write_bytes(content)
        record["stage"] = "ready"
        TX.save(record)
        TX.verify_restored_runtipi_configuration(*args, reconstructed=True)
        record["stage"] = "starting"
        TX.save(record)
        TX.finish_recovery(self.root, self.docker, self.journal, before_originals_start=verifier)
        self.assertEqual(self.states(), self.original)
        mutations = list(self.docker.calls)
        TX.verify_restored_runtipi_configuration(*args)
        self.assertEqual(self.docker.calls, mutations)
        with self.assertRaisesRegex(TX.TransactionError, "No active"):
            TX.runtipi_configuration_recovery_state(*args)

    @unittest.skipUnless(sys.platform == "linux" and shutil.which("docker"), "requires Linux rsync and Docker Compose")
    def test_runtipi_configuration_is_back_to_source_before_original_writers_restart(self):
        current, target, binding = self.runtipi_configuration_fixture()
        originals = {name: (self.root / name).read_bytes() for name in TX.RUNTIPI_CONFIGURATION_FILES}
        TX.checkpoint(self.root, self.docker, self.review(), host_writers_stopped=True)
        args = (self.root, self.docker, self.journal, current, target, binding)
        TX.prepare_runtipi_configuration(*args)
        TX.stage_runtipi_configuration(*args)
        self.assertEqual(TX.runtipi_configuration_recovery_state(*args), {name: "target" for name in originals})

        def verify_before_originals_start():
            self.assertEqual(self.docker.controller_state, "exited")
            TX.verify_restored_runtipi_configuration(*args)
        TX.recover(self.root, self.docker, self.journal, host_writers_stopped=True,
                   before_originals_start=verify_before_originals_start)
        with self.assertRaisesRegex(TX.TransactionError, "No active"):
            TX.runtipi_configuration_recovery_state(*args)
        self.assertEqual({name: (self.root / name).read_bytes() for name in originals}, originals)

    @unittest.skipUnless(shutil.which("docker"), "Docker Compose is unavailable")
    def test_runtipi_configuration_checks_a_live_user_override_excluded_from_checkpoint(self):
        override = self.root / "user-config" / "tipi-compose.yml"
        override.parent.mkdir()
        original = b'{"services": {}}\n'
        override.write_bytes(original)
        current, target, binding = self.runtipi_configuration_fixture()
        compatibility = TX.APPS.HOST.PLAN.review_412(self.root, current, target)
        copy = self.bundle / "resource-0000"
        shutil.copytree(self.root, copy, ignore=shutil.ignore_patterns("user-config"))
        storage = {"bundle": str(self.bundle), "resources": [
            {"kind": "directory", "source": str(self.root), "excludedPaths": ["user-config"]},
        ]}
        backup = {"plan": storage}
        record = {
            "id": binding["operationId"], "review": {"storage": storage},
            "backupFingerprint": TX.APPS.digest(backup),
        }
        args = (self.root, record, self.journal, current, target, binding, compatibility)
        with mock.patch.object(TX.STORAGE, "verified_manifest", return_value=backup):
            _, states, before, after, _ = TX._runtipi_configuration_record(*args)
            self.assertEqual(states, dict.fromkeys(TX.RUNTIPI_CONFIGURATION_FILES, "source"))
            self.assertEqual(before["user-config/tipi-compose.yml"], original)
            self.assertNotIn("user-config/tipi-compose.yml", after)
            override.write_bytes(original + b"\n")
            with self.assertRaisesRegex(TX.TransactionError, "differs from the approved Runtipi review"):
                TX._runtipi_configuration_record(*args)
            override.write_bytes(original)
            (copy / "VERSION").unlink()
            with self.assertRaises(FileNotFoundError):
                TX._runtipi_configuration_record(*args)

    @unittest.skipUnless(shutil.which("docker"), "Docker Compose is unavailable")
    def test_runtipi_pair_refuses_unready_or_different_operation_and_changed_backup(self):
        current, target, binding = self.runtipi_configuration_fixture()
        record = self.prepare()
        args = (self.root, self.docker, self.journal, current, target, binding)
        with self.assertRaisesRegex(TX.TransactionError, "completed stopped checkpoint"):
            TX.prepare_runtipi_configuration(*args)
        self.journal.unlink()
        TX.checkpoint(self.root, self.docker, record["review"], host_writers_stopped=True)
        self.docker.calls.clear()
        other = {**binding, "operationId": "00000000-0000-4000-8000-000000000002"}
        with self.assertRaisesRegex(TX.TransactionError, "this operation's verified backup"):
            TX.prepare_runtipi_configuration(*args[:-1], other)
        backup_root = self.bundle / "resource-0000"
        (backup_root / "VERSION").write_text("4.12.0\n")
        with self.assertRaises(ValueError):
            TX.prepare_runtipi_configuration(*args)
        self.assertEqual(self.docker.calls, [])
        self.assertNotIn("runtipiConfiguration", TX.read_record(self.journal, self.root, self.docker))

    def test_incomplete_no_backup_handoff_is_not_ready_or_recoverable_as_a_backup(self):
        value = self.no_backup_review()
        def interrupt(arguments):
            if arguments[0] == "stop":
                raise Interrupted()
        self.docker.fail = interrupt
        with self.assertRaises(Interrupted):
            TX.quiesce_without_backup(self.root, self.docker, value, host_writers_stopped=True)
        self.assertEqual(TX.RESTORE.private_json(self.journal)["stage"], "quiescing")
        with self.assertRaises(TX.TransactionError):
            TX.read_no_backup_handoff(self.journal, self.root, self.docker)
        with self.assertRaises(TX.TransactionError):
            TX.read_record(self.journal, self.root, self.docker)
        self.assertFalse(self.bundle.exists())

    def test_no_backup_handoff_rejects_resumed_writer_or_claimed_backup(self):
        value = self.no_backup_review()
        record = TX.quiesce_without_backup(self.root, self.docker, value, host_writers_stopped=True)
        self.docker.controller_state = "running"
        with self.assertRaises(TX.STORAGE.StorageError):
            TX.read_no_backup_handoff(self.journal, self.root, self.docker)
        self.docker.controller_state = "exited"
        record["backupFingerprint"] = "0" * 64
        TX.save(record)
        with self.assertRaises(TX.TransactionError):
            TX.read_no_backup_handoff(self.journal, self.root, self.docker)

    def test_review_is_read_only_and_covers_core_and_apps_without_secret_values(self):
        value = self.review()
        self.assertEqual(len(value["roles"]), 7)
        self.assertEqual(set(value["roles"].values()), {"controller", "proxy", "database", "queue", "app"})
        self.assertFalse(self.journal.exists())
        self.assertEqual(self.docker.calls, [])
        self.assertNotIn("private-value-not-for-output", json.dumps(value))

    def test_managed_core_labels_remain_in_backup_and_recover_as_core_services(self):
        for item in self.docker.services.values():
            item["labels"]["runtipi.managed"] = "true"
        before = copy.deepcopy(self.docker.apps)
        sentinel = self.root / "app-data/app-0/existing.bin"
        sentinel.write_bytes(b"preserved existing application data\x00")
        record = self.quiesce()
        roles = record["review"]["roles"]
        self.assertEqual(roles[identifier("runtipi-db")], "database")
        self.assertEqual(roles[identifier("runtipi-queue")], "queue")
        self.assertEqual(roles[identifier("runtipi-reverse-proxy")], "proxy")
        self.assertEqual(len(record["review"]["storage"]["containerStates"]), 7)
        self.recover()
        self.assertEqual(self.states(), self.original)
        self.assertEqual(self.docker.apps, before)
        self.assertEqual(sentinel.read_bytes(), b"preserved existing application data\x00")

    def test_requires_healthy_original_and_all_required_services(self):
        self.docker.controller_health = "unhealthy"
        with self.assertRaisesRegex(TX.TransactionError, "healthy"):
            self.review()
        self.docker.controller_health = "healthy"
        del self.docker.services[identifier("runtipi-db")]
        with self.assertRaisesRegex(TX.TransactionError, "Exactly one"):
            self.review()
        self.assertEqual(self.docker.calls, [])

    def test_live_size_estimates_do_not_invalidate_an_unchanged_review(self):
        original = TX.STORAGE.review
        calls = []
        def growing(*args, **kwargs):
            value = original(*args, **kwargs)
            calls.append(kwargs)
            value["estimatedBytes"] += len(calls) * 4096
            value["reviewId"] = TX.APPS.digest({key: item for key, item in value.items() if key != "reviewId"})
            return value
        with mock.patch.object(TX.STORAGE, "review", side_effect=growing):
            self.review()
        self.assertEqual(len(calls), 2)
        self.assertTrue(all(call.get("check_capacity", True) for call in calls))
        self.assertEqual(self.docker.calls, [])

    def test_live_size_changes_cannot_hide_storage_identity_changes(self):
        original = TX.STORAGE.review
        calls = 0
        def changed(*args, **kwargs):
            nonlocal calls
            value = original(*args, **kwargs)
            calls += 1
            if calls == 2:
                value["estimatedBytes"] += 4096
                value["resources"][0]["inode"] += 1
            return value
        with mock.patch.object(TX.STORAGE, "review", side_effect=changed), self.assertRaisesRegex(TX.TransactionError, "changed during review"):
            self.review()
        self.assertEqual(self.docker.calls, [])

    def test_journal_cannot_be_in_app_storage(self):
        self.journal = self.root / "app-data" / "journal.json"
        with self.assertRaises(ValueError):
            self.review()
        self.assertEqual(self.docker.calls, [])

    def test_changed_review_or_missing_host_acknowledgement_cannot_stop_anything(self):
        value = self.review()
        with self.assertRaisesRegex(TX.TransactionError, "Confirm"):
            TX.checkpoint(self.root, self.docker, value, host_writers_stopped=False)
        value["roles"][self.docker.controller_id] = "app"
        with self.assertRaisesRegex(TX.TransactionError, "edited"):
            TX.checkpoint(self.root, self.docker, value, host_writers_stopped=True)
        self.assertEqual(self.docker.calls, [])

    def test_stale_plan_cannot_stop_changed_container(self):
        value = self.review()
        self.docker.apps[identifier("app-0")]["imageId"] = "sha256:" + "d" * 64
        with self.assertRaisesRegex(TX.TransactionError, "changed"):
            TX.checkpoint(self.root, self.docker, value, host_writers_stopped=True)
        self.assertEqual(self.docker.calls, [])

    def test_disable_all_restart_policies_before_stopping_controller_apps_queue_database(self):
        record = self.quiesce()
        calls = [args for args, _ in self.docker.calls]
        self.assertTrue(all(args[0] == "update" for args in calls[:7]))
        stopped = [args[-1] for args in calls if args[0] == "stop"]
        self.assertEqual([record["review"]["roles"][key] for key in stopped], ["controller", "proxy", "app", "queue", "database"])
        self.assertEqual(self.docker.apps[identifier("app-2")]["state"], "created")
        self.assertTrue(all(policy == TX.NO_RESTART for _, policy in self.states().values()))

    def test_each_mutation_has_a_durable_private_journal(self):
        self.prepare()
        def inspect(_):
            self.assertEqual(os.stat(self.journal).st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(self.journal.read_text())["stage"], "quiescing")
        self.docker.fail = inspect
        record = TX.read_record(self.journal, self.root, self.docker)
        TX.quiesce(self.root, self.docker, record)

    def test_interruption_mid_stop_recovers_all_original_states_and_policies(self):
        self.prepare()
        def crash(args):
            if args == ["stop", identifier("app-0")]: raise Interrupted()
        self.docker.fail = crash
        with self.assertRaises(Interrupted):
            TX.quiesce(self.root, self.docker, TX.read_record(self.journal, self.root, self.docker))
        self.docker.fail = None
        self.assertEqual(self.recover()["storageRestored"], False)
        self.assertEqual(self.states(), self.original)

    def test_recovery_starts_database_queue_apps_before_controller_and_proxy(self):
        self.quiesce()
        self.docker.calls = []
        self.recover()
        started = [args[-1] for args, _ in self.docker.calls if args[0] == "start"]
        self.assertEqual(started, [identifier("runtipi-db"), identifier("runtipi-queue"), identifier("app-0"), self.docker.controller_id, identifier("runtipi-reverse-proxy")])
        self.assertEqual(self.states(), self.original)

    def test_source_bootstrap_gate_runs_after_database_queue_and_before_controller_start(self):
        self.quiesce()
        self.docker.calls = []
        def deny():
            self.assertEqual(self.docker.services[identifier('runtipi-db')]['state'], 'running')
            self.assertEqual(self.docker.services[identifier('runtipi-queue')]['state'], 'running')
            self.assertEqual(self.docker.controller_state, 'exited')
            raise ValueError('source bootstrap not proven')
        with self.assertRaisesRegex(ValueError, 'not proven'):
            TX.recover(self.root, self.docker, self.journal, host_writers_stopped=True, before_controller_start=deny)
        self.assertNotIn(['start', self.docker.controller_id], [args for args, _ in self.docker.calls])
        self.assertEqual(self.docker.controller_state, 'exited')
        called = []
        TX.recover(self.root, self.docker, self.journal, host_writers_stopped=True,
                   before_controller_start=lambda: called.append(True))
        self.assertEqual(called, [True])
        self.assertEqual(self.states(), self.original)

    def test_interrupted_policy_restoration_can_be_recovered_again(self):
        self.quiesce()
        def crash(args):
            if args == ["update", "--restart", "always", identifier("app-1")]: raise Interrupted()
        self.docker.fail = crash
        with self.assertRaises(Interrupted): self.recover()
        self.docker.fail = None
        self.recover()
        self.assertEqual(self.states(), self.original)

    def test_different_daemon_cannot_recover_or_change_any_container(self):
        self.quiesce()
        self.docker.calls = []
        self.docker.daemon_id = "another-daemon"
        with self.assertRaisesRegex(TX.TransactionError, "Docker changed"):
            self.recover()
        self.assertEqual(self.docker.calls, [])

    def test_replaced_container_or_policy_drift_blocks_recovery_before_mutation(self):
        self.quiesce()
        self.docker.calls = []
        self.docker.controller_image_id = "sha256:" + "e" * 64
        with self.assertRaisesRegex(TX.TransactionError, "definitions"):
            self.recover()
        self.assertEqual(self.docker.calls, [])

    def test_foreign_restart_policy_cannot_be_silently_overwritten(self):
        self.quiesce()
        self.docker.calls = []
        self.docker.controller_policy = {"Name": "always", "MaximumRetryCount": 0}
        with self.assertRaisesRegex(TX.TransactionError, "policy changed"):
            self.recover()
        self.assertEqual(self.docker.calls, [])

    def test_ready_transaction_requires_a_verified_backup_and_keeps_writers_stopped_on_corruption(self):
        record = self.quiesce()
        record.update(stage="ready", backupFingerprint="a" * 64)
        TX.save(record)
        with self.assertRaises(TX.STORAGE.StorageError): self.recover()
        self.assertTrue(all(state != "running" for state, _ in self.states().values()))

    def test_failed_snapshot_retains_recoverable_quiesced_services(self):
        value = self.review()
        observed = []
        def progress(phase):
            observed.append((phase, json.loads(self.journal.read_text())["stage"]))
        with mock.patch.object(TX.STORAGE, "capture", side_effect=RuntimeError("disk full")):
            with self.assertRaisesRegex(RuntimeError, "disk full"):
                TX.checkpoint(self.root, self.docker, value, host_writers_stopped=True, progress=progress)
        self.assertEqual(observed, [("stopping", "quiescing"), ("snapshotting", "snapshotting")])
        self.assertEqual(json.loads(self.journal.read_text())["stage"], "snapshotting")
        self.recover()
        self.assertEqual(self.states(), self.original)

    def test_progress_reports_ready_only_after_verified_backup_is_durable(self):
        value = self.review()
        observed = []
        def progress(phase):
            saved = json.loads(self.journal.read_text())
            observed.append((phase, saved['stage']))
            if phase == 'snapshot-ready':
                self.assertIn('backupFingerprint', saved)
                self.assertTrue(all(state != 'running' for state, _ in self.states().values()))
                verified.assert_called_once_with(self.bundle)
        with mock.patch.object(TX.STORAGE, 'capture'), \
                mock.patch.object(TX.STORAGE, 'verified_manifest', return_value={'plan': value['storage'], 'copies': []}) as verified:
            TX.checkpoint(self.root, self.docker, value, host_writers_stopped=True, progress=progress)
        self.assertEqual(observed, [('stopping', 'quiescing'), ('snapshotting', 'snapshotting'), ('snapshot-ready', 'ready')])

    def test_completed_recovery_cannot_be_replayed(self):
        self.quiesce()
        self.recover()
        self.docker.calls = []
        with self.assertRaisesRegex(TX.TransactionError, "already recovered"):
            self.recover()
        self.assertEqual(self.docker.calls, [])

    def test_native_child_retains_the_operation_lock_after_parent_releases_it(self):
        with TX.APPS.HOST.host_lock(self.root) as descriptor:
            child = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.buffer.read(1)"], stdin=subprocess.PIPE, pass_fds=(descriptor,))
        try:
            with self.assertRaisesRegex(ValueError, "operation is in progress"):
                with TX.APPS.HOST.host_lock(self.root):
                    self.fail("Native child lost the installation lock")
        finally:
            child.communicate(b"x", timeout=5)
        with TX.APPS.HOST.host_lock(self.root):
            pass


if __name__ == "__main__":
    unittest.main()
