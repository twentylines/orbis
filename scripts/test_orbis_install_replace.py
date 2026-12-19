import copy
import importlib.util
import json
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest import mock


SPEC = importlib.util.spec_from_file_location("install_replace", Path(__file__).with_name("orbis-install-replace.py"))
assert SPEC and SPEC.loader
REPLACE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(REPLACE)

OLD = "1" * 64
NEW = "2" * 64
OLD_IMAGE = "sha256:" + "a" * 64
NEW_IMAGE = "sha256:" + "b" * 64
TARGET = {"schema": "orbis.release.v1", "image": "ghcr.io/twentylines/orbis", "digest": "sha256:" + "d" * 64, "tag": "v0.1.0-beta.64", "commit": "c" * 40, "runtipiCompatibility": "4.10.1", "installationProtocol": "orbis.installation-state.v1"}


class Reader:
    def __init__(self):
        self.rows = []
        self.prior = {"Env": ["PATH=/old"], "Cmd": ["old-main"], "Entrypoint": ["old-entry"], "WorkingDir": "/app", "User": "", "Labels": {"org.opencontainers.image.version": "4.10.1"}}
        self.incoming = {"Env": ["PATH=/new", "NEW_DEFAULT=present"], "Cmd": ["new-main"], "Entrypoint": ["new-entry"], "WorkingDir": "/app", "User": "", "Labels": {"org.opencontainers.image.version": "v0.1.0-beta.64"}}

    def _object(self, args):
        if args[:2] == ["network", "inspect"]:
            return {"id": "network-id"}
        return copy.deepcopy(self.prior if args[-1] == OLD_IMAGE else self.incoming)

    def containers(self):
        return copy.deepcopy(self.rows)


class ReplacementTests(unittest.TestCase):
    def test_stock_conversion_runs_only_after_checkpoint_and_rolls_back_on_uncertain_execution(self):
        volume = {"Name": "fixture-volume"}
        source = {"ledger": [{"createdAt": 1, "hash": "a" * 64}], "postgresMajor": 14, "pendingApps": 0}
        target = [{"createdAt": n, "hash": "b" * 64} for n in range(1, 36)]
        converted = {**source, "ledger": target}
        for fault in (None, "checkpoint drift", "lost SQL reply"):
            with self.subTest(fault=fault), ExitStack() as stack:
                reader = mock.Mock()
                value = {
                    "root": "/install", "mode": "keep", "target": TARGET, "files": {},
                    "checkpoint": {"journal": "/vault/checkpoint", "roles": {OLD: "controller", NEW: "database", OLD_IMAGE: "queue"}},
                    "database": source, "image": {"ledger": target}, "cliVolume": volume, "databaseConversion": REPLACE.STOCK_412,
                }
                record = {"review": value, "stage": "prepared", "retainedName": "retained"}
                events = []

                def change(command):
                    events.append(command[0])
                    if command[0] == "exec" and fault == "lost SQL reply":
                        raise OSError("Docker reply lost")

                reader.change.side_effect = change
                patches = [
                    (REPLACE, "save", mock.Mock(side_effect=lambda item: events.append(item["stage"]))),
                    (REPLACE.TX, "checkpoint", mock.Mock(side_effect=lambda *a, **kw: events.append("checkpoint"))),
                    (REPLACE.TX, "read_record", mock.Mock(return_value={
                        "stage": "ready", "review": value["checkpoint"], "backupFingerprint": None if fault == "checkpoint drift" else "sealed",
                    })),
                    (REPLACE.TX, "require_healthy", mock.Mock()),
                    (REPLACE, "start_originals", mock.Mock()),
                    (REPLACE, "wait_broker", mock.Mock()),
                    (REPLACE, "check_originals", mock.Mock()),
                    (REPLACE, "original", mock.Mock(return_value=self.raw)),
                    (REPLACE, "cli_volume", mock.Mock(return_value=volume)),
                    (REPLACE, "files", mock.Mock(return_value={})),
                    (REPLACE.COMPAT, "database", mock.Mock(side_effect=[source, converted])),
                    (REPLACE.COMPAT, "idle_app_queue", mock.Mock()),
                    (REPLACE.COMPAT, "stock_412_sql", mock.Mock(return_value="fixture SQL")),
                    (REPLACE.HOST.STAGE, "stage", mock.Mock(side_effect=lambda *a: events.append("stage-image"))),
                    (REPLACE, "create_candidate", mock.Mock()),
                    (REPLACE, "remove_candidate", mock.Mock()),
                    (REPLACE, "finish", mock.Mock(return_value="finished")),
                    (REPLACE, "rollback", mock.Mock(side_effect=lambda *a: events.append("rollback"))),
                ]
                for owner, name, value_to_patch in patches:
                    stack.enter_context(mock.patch.object(owner, name, value_to_patch))
                if fault:
                    with self.assertRaisesRegex(REPLACE.ReplacementError, "original Runtipi installation was recovered"):
                        REPLACE._apply_record(record, reader)
                    self.assertEqual(events[-1], "rollback")
                    self.assertNotIn("stage-image", events)
                    self.assertEqual(events.count("exec"), int(fault == "lost SQL reply"))
                else:
                    self.assertEqual(REPLACE._apply_record(record, reader), "finished")
                    self.assertLess(events.index("checkpoint"), events.index("converting-database"))
                    self.assertLess(events.index("converting-database"), events.index("exec"))
                    self.assertLess(events.index("exec"), events.index("database-converted"))
                    self.assertLess(events.index("database-converted"), events.index("stage-image"))
                    reader.change.assert_any_call([
                        "exec", NEW, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "tipi", "-d", "tipi", "-Atqc", "fixture SQL",
                    ])

    def test_review_seals_optional_host_override_and_rejects_symlinks(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            baseline = REPLACE.files(root)
            self.assertNotIn("orbis-host-compose.yml", baseline)
            override = root / "orbis-host-compose.yml"
            override.write_text("services: {}\n")
            sealed = REPLACE.files(root)
            self.assertIsNotNone(sealed[override.name])
            override.write_text("services: {runtipi: {environment: {CHANGED: yes}}}\n")
            self.assertNotEqual(REPLACE.files(root), sealed)
            override.unlink()
            override.symlink_to(root / "missing.yml")
            with self.assertRaisesRegex(ValueError, "regular file"):
                REPLACE.files(root)

    def setUp(self):
        self.reader = Reader()
        self.raw = {
            "Id": OLD, "Image": OLD_IMAGE, "Name": "/orbis-previous-transaction", "State": {"Status": "exited"},
            "Config": {"Image": "ghcr.io/runtipi/runtipi:v4.10.1", "Hostname": "original-hostname", "Env": ["PATH=/old", "PRIVATE_SETTING=private-fixture-value", "ORBIS_INSTALLER_PHASE=hold"], "Cmd": ["old-main"], "Entrypoint": ["old-entry"], "WorkingDir": "/app", "User": "", "Labels": {"org.opencontainers.image.version": "4.10.1", "com.docker.compose.project": "runtipi", "user-label": "retained"}},
            "HostConfig": {"RestartPolicy": dict(REPLACE.TX.NO_RESTART), "PortBindings": {"3000/tcp": [{"HostIp": "127.0.0.1", "HostPort": "3000"}]}, "PublishAllPorts": False, "Memory": 335544320, "ReadonlyRootfs": True, "Binds": ["/srv/install/state:/data/state:rw"], "ExtraHosts": ["internal:192.0.2.2"]},
            "NetworkSettings": {"Networks": {"runtipi-network": {"NetworkID": "network-id", "IPAMConfig": {"IPv4Address": "172.29.64.4"}, "Aliases": ["runtipi"], "DriverOpts": {"option": "retained"}}}},
        }
        self.record = {
            "schema": REPLACE.SCHEMA, "id": "00000000-0000-4000-8000-000000000001", "retainedName": "orbis-previous-transaction", "stage": "holding",
            "review": {"mode": "keep", "target": TARGET, "controllerName": "runtipi", "image": {"imageId": NEW_IMAGE}, "checkpoint": {"roles": {OLD: "controller"}, "storage": {"containerStates": [{"id": OLD, "restartPolicy": {"Name": "unless-stopped", "MaximumRetryCount": 0}}]}}},
        }
        self.record["quiescedConfiguration"] = REPLACE.APPS.digest({key: self.raw[key] for key in ("Config", "HostConfig")})
        patcher = mock.patch.object(REPLACE, "inspect", side_effect=lambda _, key: copy.deepcopy(self.raw if key == OLD else self.created))
        patcher.start()
        self.addCleanup(patcher.stop)

    def create(self, phase):
        self.record["candidatePhase"] = phase
        body = REPLACE.payload(self.record, self.reader, phase)
        self.created = {"Id": NEW, "Image": NEW_IMAGE, "Name": "/runtipi", "State": {"Status": "created"}, "Config": {k: v for k, v in body.items() if k not in {"HostConfig", "NetworkingConfig"}}, "HostConfig": copy.deepcopy(body["HostConfig"]), "NetworkSettings": copy.deepcopy(self.raw["NetworkSettings"])}
        self.reader.rows = [{"id": NEW, "name": "runtipi"}, {"id": OLD, "name": self.record["retainedName"]}]
        return body

    def test_hold_and_resume_preserve_host_settings_but_publish_no_ports(self):
        before = copy.deepcopy(self.raw)
        for phase in ["hold", "resume"]:
            with self.subTest(phase=phase):
                body = self.create(phase)
                self.assertEqual(body["HostConfig"]["PortBindings"], {})
                for key in ["Memory", "ReadonlyRootfs", "Binds", "ExtraHosts"]:
                    self.assertEqual(body["HostConfig"][key], self.raw["HostConfig"][key])
                self.assertEqual(body["NetworkingConfig"]["EndpointsConfig"]["runtipi-network"]["IPAMConfig"], {"IPv4Address": "172.29.64.4"})
                self.assertEqual(REPLACE.candidate(self.record, self.reader)["Id"], NEW)
        self.assertEqual(self.raw, before)

    def test_build_number_comes_only_from_the_target_image(self):
        self.reader.incoming["Env"].append("ORBIS_BUILD_NUMBER=261220b")
        self.raw["Config"]["Env"].extend(["ORBIS_BUILD_NUMBER=stale", "ORBIS_STALE=1"])
        self.record["quiescedConfiguration"] = REPLACE.APPS.digest({key: self.raw[key] for key in ("Config", "HostConfig")})
        for phase in ("hold", "resume", "normal"):
            with self.subTest(phase=phase):
                environment = self.create(phase)["Env"]
                self.assertIn("ORBIS_BUILD_NUMBER=261220b", environment)
                self.assertNotIn("ORBIS_BUILD_NUMBER=stale", environment)
                self.assertNotIn("ORBIS_STALE=1", environment)

    def test_normal_activation_restores_ports_without_installer_flags(self):
        body = self.create("normal")
        environment = dict(item.split("=", 1) for item in body["Env"])
        self.assertNotIn("ORBIS_INSTALLER_PHASE", environment)
        self.assertNotIn("ORBIS_INSTALLER_TRANSACTION", environment)
        self.assertEqual(body["HostConfig"]["PortBindings"], self.raw["HostConfig"]["PortBindings"])

    def test_stock_fresh_preserves_the_reviewed_configuration_through_normal_activation(self):
        for mode, conversion, read_only in (
            ('fresh', REPLACE.STOCK_412, 'true'), ('keep', REPLACE.STOCK_412, None), ('fresh', None, None),
        ):
            self.record['review'].update(mode=mode, databaseConversion=conversion)
            for phase in ('hold', 'resume', 'normal'):
                with self.subTest(mode=mode, conversion=conversion, phase=phase):
                    body = REPLACE._controller_payload(self.record, self.reader, phase)
                    environment = dict(item.split('=', 1) for item in body['Env'])
                    self.assertEqual(environment.get('ORBIS_INSTALLER_READ_ONLY_CONFIG'), read_only)
                    self.assertEqual(environment.get('ORBIS_INSTALLER_PHASE'), phase if phase != 'normal' else None)
                    self.assertEqual(environment.get('ORBIS_CONTROLLER_PRESERVE_NETWORK_ACCESS'),
                                     '1' if phase == 'normal' else None)

    def test_stock_candidate_must_retain_the_reviewed_cli_volume(self):
        mount = {"Type": "volume", "Name": "fixture-cli", "Source": "/var/fixture-cli",
                 "Destination": "/data/.secrets", "RW": True}
        self.record["review"].update(databaseConversion=REPLACE.STOCK_412, cliVolume=mount)
        self.create("normal")
        self.created["Mounts"] = [dict(mount)]
        with mock.patch.object(REPLACE.TX.STORAGE, "mount_source"):
            self.assertEqual(REPLACE.candidate(self.record, self.reader)["Id"], NEW)
            self.created["Mounts"][0]["Name"] = "unexpected-volume"
            with self.assertRaisesRegex(REPLACE.ReplacementError, "different CLI credential volume"):
                REPLACE.candidate(self.record, self.reader)

    def test_target_defaults_replace_old_image_defaults_and_user_overrides_survive(self):
        body = self.create("hold")
        self.assertEqual(body["Cmd"], ["new-main"])
        self.assertEqual(body["Entrypoint"], ["new-entry"])
        environment = dict(item.split("=", 1) for item in body["Env"])
        self.assertEqual(environment["PATH"], "/new")
        self.assertEqual(environment["PRIVATE_SETTING"], "private-fixture-value")
        self.assertEqual(environment["NEW_DEFAULT"], "present")
        self.assertEqual(body["Labels"]["user-label"], "retained")
        self.assertEqual(body["Labels"]["org.opencontainers.image.version"], TARGET["tag"])

    def test_explicit_custom_command_is_preserved(self):
        self.raw["Config"]["Cmd"] = ["custom-command"]
        self.record["quiescedConfiguration"] = REPLACE.APPS.digest({key: self.raw[key] for key in ("Config", "HostConfig")})
        self.assertEqual(self.create("hold")["Cmd"], ["custom-command"])

    def test_engine_oom_default_is_normalized_without_changing_explicit_preferences(self):
        for setting, expected in [(None, False), (False, False), (True, True)]:
            self.raw["HostConfig"]["OomKillDisable"] = setting
            self.record["quiescedConfiguration"] = REPLACE.APPS.digest({key: self.raw[key] for key in ("Config", "HostConfig")})
            with self.subTest(setting=setting):
                self.assertEqual(self.create("hold")["HostConfig"]["OomKillDisable"], expected)

    def test_only_probed_logging_defaults_and_original_overrides_are_accepted(self):
        self.raw["HostConfig"]["LogConfig"] = {"Type": "json-file", "Config": {"max-file": "5"}}
        self.record["quiescedConfiguration"] = REPLACE.APPS.digest({key: self.raw[key] for key in ("Config", "HostConfig")})
        defaults = {"Type": "json-file", "Config": {"max-size": "10m", "max-file": "3"}}
        self.record["review"]["image"]["loggingDefaults"] = REPLACE.COMPAT.logging_defaults(defaults)
        for change in (None, "override", "default", "missing", "extra", "driver", "binds"):
            with self.subTest(change=change):
                self.create("hold")
                config = self.created["HostConfig"]["LogConfig"]
                config["Config"]["max-size"] = "10m"
                if change == "override": config["Config"]["max-file"] = "6"
                if change == "default": config["Config"]["max-size"] = "20m"
                if change == "missing": config["Config"].pop("max-size")
                if change == "extra": config["Config"]["labels"] = "unreviewed"
                if change == "driver": config["Type"] = "local"
                if change == "binds": self.created["HostConfig"]["Binds"].append("/unreviewed:/extra:rw")
                if change is None:
                    self.assertEqual(REPLACE.candidate(self.record, self.reader)["Id"], NEW)
                    self.record["candidate"] = {"id": NEW, "definition": REPLACE.candidate_definition(self.created)}
                    config["Config"]["max-size"] = "20m"
                    with self.assertRaisesRegex(REPLACE.ReplacementError, "definition changed"):
                        REPLACE.candidate(self.record, self.reader)
                    self.record.pop("candidate")
                else:
                    with self.assertRaisesRegex(REPLACE.ReplacementError, "Binds" if change == "binds" else "LogConfig"):
                        REPLACE.candidate(self.record, self.reader)

    def test_wrong_transaction_image_or_phase_is_not_removed_or_adopted(self):
        for key, value in [("Image", "sha256:" + "f" * 64), ("transaction", "another"), ("phase", "normal")]:
            self.create("hold")
            if key == "Image": self.created["Image"] = value
            else: self.created["Config"]["Labels"]["io.orbis.installation." + key] = value
            with self.subTest(key=key), self.assertRaisesRegex(REPLACE.ReplacementError, "differs"):
                REPLACE.candidate(self.record, self.reader)

    def test_unrecorded_created_container_must_match_full_creation_intent(self):
        self.create("hold")
        self.created["HostConfig"]["Binds"].append("/unreviewed:/data/extra:rw")
        with self.assertRaisesRegex(REPLACE.ReplacementError, "host settings: Binds") as error:
            REPLACE.candidate(self.record, self.reader)
        self.assertNotIn("/unreviewed", str(error.exception))

    def test_apply_accepts_live_estimate_growth_but_not_identity_or_configuration_drift(self):
        class BeforeMutation(BaseException):
            pass
        value = {"mode": "keep", "target": TARGET, "journal": "/private/replacement.json", "files": {".env": "sealed"}, "checkpoint": {"roles": {OLD: "controller"}, "storage": {"bundle": "/private/backup", "resources": [{"inode": 1}], "estimatedBytes": 4096}}}
        for field in ("size", "inode", "files"):
            changed = copy.deepcopy(value)
            changed["checkpoint"]["storage"]["estimatedBytes"] += 4096
            if field == "inode":
                changed["checkpoint"]["storage"]["resources"][0]["inode"] += 1
            if field == "files":
                changed["files"][".env"] = "different"
            with self.subTest(field=field), mock.patch.object(REPLACE, "validate_review"), mock.patch.object(REPLACE, "review", return_value=changed), mock.patch.object(REPLACE, "save", side_effect=BeforeMutation()) as save:
                with self.assertRaises(BeforeMutation if field == "size" else REPLACE.ReplacementError):
                    REPLACE.apply(Path("/install"), self.reader, value, host_writers_stopped=True)
                self.assertEqual(save.call_count, 1 if field == "size" else 0)

    def test_rejected_owned_creation_can_be_removed_without_starting_it(self):
        with tempfile.TemporaryDirectory() as folder:
            self.record["review"]["journal"] = str(Path(folder) / "journal.json")
            def create(_name, body):
                self.created = {"Id": NEW, "Image": NEW_IMAGE, "Name": "/runtipi", "State": {"Status": "created"}, "Config": {key: value for key, value in body.items() if key not in {"HostConfig", "NetworkingConfig"}}, "HostConfig": copy.deepcopy(body["HostConfig"]), "NetworkSettings": copy.deepcopy(self.raw["NetworkSettings"])}
                self.created["HostConfig"]["Memory"] += 1
                self.reader.rows = [{"id": NEW, "name": "runtipi"}]
                return NEW
            self.reader.change = mock.Mock()
            with mock.patch.object(REPLACE, "Engine") as engine:
                engine.return_value.create.side_effect = create
                with self.assertRaisesRegex(REPLACE.ReplacementError, "host settings"):
                    REPLACE.create_candidate(self.record, self.reader, "hold")
            self.assertEqual(self.record["candidate"]["id"], NEW)
            self.assertFalse(self.record["candidate"]["validated"])
            self.assertEqual(self.reader.change.call_count, 0)
            REPLACE.remove_candidate(self.record, self.reader)
            self.assertEqual(self.reader.change.call_args_list, [mock.call(["update", "--restart", "no", NEW]), mock.call(["rm", NEW])])

    def test_known_candidate_definition_drift_is_refused(self):
        self.create("normal")
        self.record["candidate"] = {"id": NEW, "definition": REPLACE.candidate_definition(self.created)}
        self.created["HostConfig"]["Memory"] += 1
        with self.assertRaisesRegex(REPLACE.ReplacementError, "definition changed"):
            REPLACE.candidate(self.record, self.reader)

    def test_interruption_after_policy_restore_does_not_invalidate_known_candidate(self):
        self.create("normal")
        self.record["candidate"] = {"id": NEW, "definition": REPLACE.candidate_definition(self.created)}
        self.created["HostConfig"]["RestartPolicy"] = {"Name": "unless-stopped", "MaximumRetryCount": 0}
        self.assertEqual(REPLACE.candidate(self.record, self.reader)["Id"], NEW)
        self.created["HostConfig"]["RestartPolicy"] = {"Name": "always", "MaximumRetryCount": 0}
        with self.assertRaisesRegex(REPLACE.ReplacementError, "restart policy"):
            REPLACE.candidate(self.record, self.reader)

    def test_engine_unset_oom_default_is_stable_across_create_start_and_recovery(self):
        self.create("normal")
        self.record["candidate"] = {"id": NEW, "definition": REPLACE.candidate_definition(self.created)}
        self.created["HostConfig"]["OomKillDisable"] = None
        self.created["State"]["Status"] = "running"
        self.assertEqual(REPLACE.candidate(self.record, self.reader)["Id"], NEW)
        self.created["HostConfig"]["OomKillDisable"] = True
        with self.assertRaisesRegex(REPLACE.ReplacementError, "definition changed"):
            REPLACE.candidate(self.record, self.reader)

    def test_retained_original_cannot_start_or_change_configuration(self):
        self.raw["State"]["Status"] = "running"
        with self.assertRaisesRegex(REPLACE.ReplacementError, "stopped"):
            self.create("hold")
        self.raw["State"]["Status"] = "exited"
        self.raw["Config"]["Env"].append("CHANGED=1")
        with self.assertRaisesRegex(REPLACE.ReplacementError, "configuration changed"):
            self.create("hold")

    def test_creation_payload_and_secret_values_are_not_persisted_in_journal(self):
        self.create("hold")
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "journal.json"
            self.record["review"]["journal"] = str(path)
            REPLACE.save(self.record)
            text = path.read_text()
            self.assertNotIn("private-fixture-value", text)
            self.assertNotIn("PRIVATE_SETTING", text)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_public_activation_cannot_be_silently_rewound(self):
        self.record["stage"] = "committing"
        with self.assertRaisesRegex(REPLACE.ReplacementError, "Public activation has begun"):
            REPLACE.rollback(self.record, self.reader)

    def test_commit_is_durable_before_an_application_port_can_open(self):
        class StopBeforeActivation(BaseException):
            pass
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "journal.json"
            self.record["review"]["journal"] = str(path)
            def start(record, _reader, roles):
                self.assertIn("app", roles)
                self.assertEqual(json.loads(path.read_text())["stage"], "committing")
                raise StopBeforeActivation()
            with mock.patch.object(REPLACE, "check_originals"), mock.patch.object(REPLACE, "start_originals", side_effect=start):
                with self.assertRaises(StopBeforeActivation):
                    REPLACE.finish(self.record, self.reader)

    def test_fresh_resume_uses_rotated_secret_instead_of_retained_controller_environment(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / ".env").write_text('JWT_SECRET=rotated-fixture-key\n')
            (root / 'state').mkdir()
            self.record["review"].update(mode="fresh", root=folder)
            self.record['review']['fresh'] = {'reviewed': 'synthetic-authentication-state'}
            self.record["freshReset"] = {"jwtHash": REPLACE.FRESH.key_hash("rotated-fixture-key"), "cacheRevoked": True,
                'passkeysRevoked': True, 'reviewSha256': REPLACE.FRESH.review_digest(self.record['review']['fresh']),
                'authenticationSha256': REPLACE.FRESH.review_digest(REPLACE.FRESH.authentication(root))}
            self.raw["Config"]["Env"].append("JWT_SECRET=old-fixture-key")
            self.record["quiescedConfiguration"] = REPLACE.APPS.digest({key: self.raw[key] for key in ("Config", "HostConfig")})
            body = self.create("resume")
            self.assertEqual(dict(item.split("=", 1) for item in body["Env"])["JWT_SECRET"], "rotated-fixture-key")
            (root / ".env").write_text('JWT_SECRET=unexpected-key\n')
            with self.assertRaisesRegex(REPLACE.ReplacementError, "signing key changed"):
                REPLACE.payload(self.record, self.reader, "normal")

    def test_fresh_cannot_publish_before_credential_revocation_is_recorded(self):
        self.record["review"]["mode"] = "fresh"
        with self.assertRaisesRegex(REPLACE.ReplacementError, "Root ownership permit"):
            REPLACE.finish(self.record, self.reader)
        self.assertEqual(self.record["stage"], "holding")

    def fresh_receipt(self):
        if not hasattr(self, 'fresh_root'):
            temporary = tempfile.TemporaryDirectory()
            self.addCleanup(temporary.cleanup)
            self.fresh_root = Path(temporary.name).resolve()
            (self.fresh_root / 'state').mkdir()
        self.record['review'].update(mode='fresh', fresh={'reviewed': 'synthetic-authentication-state'}, root=str(self.fresh_root))
        receipt = {'jwtHash': 'a' * 64, 'cacheRevoked': True, 'passkeysRevoked': True,
                   'reviewSha256': REPLACE.FRESH.review_digest(self.record['review']['fresh']),
                   'authenticationSha256': REPLACE.FRESH.review_digest(REPLACE.FRESH.authentication(self.fresh_root))}
        self.record['freshReset'] = receipt
        return receipt

    def test_old_fresh_receipt_holds_before_any_candidate_or_finish_side_effect(self):
        self.record['review'].update(mode='fresh', fresh={'reviewed': 'synthetic-authentication-state'})
        self.record['freshReset'] = {'jwtHash': 'a' * 64, 'cacheRevoked': True}
        original = copy.deepcopy(self.record)
        for phase in ('hold', 'resume', 'normal'):
            with self.subTest(phase=phase), mock.patch.object(REPLACE, 'save') as save, mock.patch.object(REPLACE, 'Engine') as engine:
                with self.assertRaisesRegex(REPLACE.ReplacementError, 'revocation must finish'):
                    REPLACE.create_candidate(self.record, self.reader, phase)
                save.assert_not_called()
                engine.assert_not_called()
            with self.assertRaisesRegex(REPLACE.ReplacementError, 'revocation must finish'):
                REPLACE.payload(self.record, self.reader, phase)
        with mock.patch.object(REPLACE, 'save') as save, mock.patch.object(REPLACE, 'start_originals') as start:
            with self.assertRaisesRegex(REPLACE.ReplacementError, 'Root ownership permit'):
                REPLACE.finish(self.record, self.reader)
            save.assert_not_called()
            start.assert_not_called()
        self.assertEqual(self.record, original)

    def test_fresh_revocation_flags_are_strict_booleans_and_receipt_binds_review(self):
        for field in ('cacheRevoked', 'passkeysRevoked'):
            for invalid in (None, False, 1, 'true', {}, []):
                receipt = self.fresh_receipt()
                receipt[field] = invalid
                with self.subTest(field=field, kind=type(invalid).__name__), self.assertRaises(REPLACE.ReplacementError):
                    REPLACE.require_fresh_revocation(self.record)
        receipt = self.fresh_receipt()
        self.record['review']['fresh']['reviewed'] = 'different-reviewed-state'
        with self.assertRaisesRegex(REPLACE.ReplacementError, 'current review'):
            REPLACE.require_fresh_revocation(self.record)
        self.assertNotEqual(receipt['reviewSha256'], REPLACE.FRESH.review_digest(self.record['review']['fresh']))

    def test_current_fresh_receipt_cannot_substitute_for_root_ownership(self):
        self.fresh_receipt()
        before = copy.deepcopy(self.record)
        with mock.patch.object(REPLACE, 'save') as save, mock.patch.object(REPLACE, 'start_originals') as start:
            with self.assertRaisesRegex(REPLACE.ReplacementError, 'Root ownership permit'):
                REPLACE.finish(self.record, self.reader)
            save.assert_not_called()
            start.assert_not_called()
        self.assertEqual(self.record, before)

    def test_finished_journal_and_copied_recovery_location_cannot_be_replayed(self):
        self.fresh_receipt()
        self.record['stage'] = 'complete'
        original = copy.deepcopy(self.record)
        with mock.patch.object(REPLACE, 'save') as save:
            with self.assertRaisesRegex(REPLACE.ReplacementError, 'cannot be replayed'):
                REPLACE.finish(self.record, self.reader)
            save.assert_not_called()
        self.assertEqual(self.record, original)
        self.reader.context = 'explicit-context'
        self.record['stage'] = 'committing'
        self.record['review'].update(root='/original-installation', dockerContext=self.reader.context, journal='/private/original-journal.json')
        with mock.patch.object(REPLACE.TX.RESTORE, 'private_json', return_value=self.record), mock.patch.object(REPLACE, 'validate_review'), \
                mock.patch.object(REPLACE, 'finish') as finish, mock.patch.object(REPLACE, 'check_originals') as check:
            with self.assertRaisesRegex(REPLACE.ReplacementError, 'another installation'):
                REPLACE.recover(Path('/original-installation'), self.reader, Path('/private/copied-journal.json'), host_writers_stopped=True)
            finish.assert_not_called()
            check.assert_not_called()

    def test_old_and_current_receipt_recovery_hold_without_root_ownership(self):
        self.fresh_receipt()
        self.reader.context = 'explicit-context'
        journal = Path('/private/current-journal.json')
        self.record['stage'] = 'committing'
        self.record['review'].update(dockerContext=self.reader.context, journal=str(journal))
        root = Path(self.record['review']['root'])
        original = copy.deepcopy(self.record)
        self.record['freshReset'].pop('passkeysRevoked')
        old = copy.deepcopy(self.record)
        with mock.patch.object(REPLACE.TX.RESTORE, 'private_json', side_effect=lambda _: copy.deepcopy(self.record)), \
                mock.patch.object(REPLACE, 'validate_review'), mock.patch.object(REPLACE, 'finish', return_value={'result': 'fixture-resumed'}) as finish, \
                mock.patch.object(REPLACE, 'check_originals') as check, mock.patch.object(REPLACE, 'save') as save:
            with self.assertRaisesRegex(REPLACE.ReplacementError, 'Root ownership permit'):
                REPLACE.recover(root, self.reader, journal, host_writers_stopped=True)
            finish.assert_not_called()
            check.assert_not_called()
            save.assert_not_called()
            self.assertEqual(self.record, old)
            self.record = original
            with self.assertRaisesRegex(REPLACE.ReplacementError, 'Root ownership permit'):
                REPLACE.recover(root, self.reader, journal, host_writers_stopped=True)
            finish.assert_not_called()
            check.assert_not_called()
            save.assert_not_called()
            self.assertEqual(self.record, original)

    def test_recreated_passkey_or_replaced_authentication_parent_cannot_use_valid_revocation_receipt(self):
        self.fresh_receipt()
        auth = self.fresh_root / 'state/auth'
        auth.mkdir(mode=0o700)
        file = auth / 'passkeys.json'
        file.write_text('{"old-credential":"retained"}')
        file.chmod(0o600)
        with mock.patch.object(REPLACE, 'save') as save, mock.patch.object(REPLACE, 'start_originals') as start:
            with self.assertRaisesRegex(REPLACE.ReplacementError, 'Root ownership permit'):
                REPLACE.finish(self.record, self.reader)
            save.assert_not_called()
            start.assert_not_called()
        self.assertEqual(file.read_text(), '{"old-credential":"retained"}')
        state = self.fresh_root / 'state'
        state.rename(self.fresh_root / 'retained-old-state')
        state.mkdir()
        with self.assertRaisesRegex(REPLACE.ReplacementError, 'keep the installation stopped'):
            REPLACE.require_fresh_revocation(self.record)
        self.assertEqual((self.fresh_root / 'retained-old-state/auth/passkeys.json').read_text(), '{"old-credential":"retained"}')

    def test_forward_recovery_preserves_new_keys_after_validated_normal_candidate_admission(self):
        self.fresh_receipt()
        self.record.update(stage='committing', candidatePhase='normal', candidate={'id': NEW, 'definition': 'c' * 64, 'validated': True})
        auth = self.fresh_root / 'state/auth'
        auth.mkdir(mode=0o700)
        file = auth / 'passkeys.json'
        file.write_text('{"new-account-key":"keep after activation"}')
        file.chmod(0o600)
        REPLACE.require_fresh_revocation(self.record)
        self.assertEqual(file.read_text(), '{"new-account-key":"keep after activation"}')
        self.record['freshReset']['passkeysRevoked'] = 1
        with self.assertRaisesRegex(REPLACE.ReplacementError, 'revocation must finish'):
            REPLACE.require_fresh_revocation(self.record)


if __name__ == "__main__":
    unittest.main()
