import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock


SPEC = importlib.util.spec_from_file_location("orbis_host", Path(__file__).with_name("orbis-host.py"))
assert SPEC and SPEC.loader
HOST = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HOST)

MANIFEST = {
    "schema": "orbis.release.v1",
    "image": "ghcr.io/twentylines/orbis",
    "tag": "v0.1.0-beta.3",
    "commit": "a" * 40,
    "digest": "sha256:" + "b" * 64,
    "runtipiCompatibility": "4.10.1",
}
IMAGE = f"{MANIFEST['image']}@{MANIFEST['digest']}"
HEALTHY = {"state": "running", "health": "healthy", "image": IMAGE}


class OrbisHostTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for name in ("docker-compose.yml", ".env"):
            (self.root / name).write_text("safe fixture\n")
        (self.root / "orbis-compose.yml").write_text(HOST.STAGE.staged_content(MANIFEST))
        patch = mock.patch.object(HOST.PLAN, "plan", return_value={"result": "plan-ready"})
        patch.start()
        self.addCleanup(patch.stop)

    def test_enrollment_requires_exact_healthy_image(self):
        with mock.patch.object(HOST, "docker", return_value=subprocess.CompletedProcess([], 0)), mock.patch.object(
            HOST, "current_core", return_value={**HEALTHY, "image": "ghcr.io/runtipi/runtipi:v4.10.1"}
        ):
            with self.assertRaisesRegex(ValueError, "running and healthy"):
                HOST.execute(self.root, MANIFEST, "runtipi-test", "enroll", str(self.root))
        self.assertFalse((self.root / HOST.STATE_NAME).exists())

    def test_mutating_operations_share_a_host_lock(self):
        with HOST.host_lock(self.root):
            with self.assertRaisesRegex(ValueError, "in progress"):
                with HOST.host_lock(self.root):
                    pass

    def test_host_subprocess_inherits_the_lock_only_during_its_operation(self):
        with HOST.host_lock(self.root) as descriptor:
            expected = str(os.fstat(descriptor).st_ino)
            command = [sys.executable, "-c", f"import os; print(os.fstat({descriptor}).st_ino)"]
            result = HOST.run(command, self.root)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(result.stdout.strip(), expected)
        self.assertIsNone(HOST.LOCK_DESCRIPTOR.get())

    def test_component_borrows_the_existing_lease_without_unlocking_its_parent(self):
        with HOST.host_lock_lease(self.root) as lease:
            with HOST.host_lock(self.root,inherited=lease) as descriptor:
                self.assertNotEqual(descriptor,lease[0])
                self.assertEqual(os.fstat(descriptor).st_ino,os.fstat(lease[0]).st_ino)
            with self.assertRaisesRegex(ValueError,'in progress'):
                with HOST.host_lock(self.root):self.fail('Parent lease was released')
            with mock.patch.object(HOST,'require_no_capture_fence',side_effect=ValueError('capture hold')):
                with self.assertRaisesRegex(ValueError,'capture hold'):
                    with HOST.host_lock(self.root,inherited=lease):self.fail('Capture hold was bypassed')
        self.assertIsNone(HOST.LOCK_DESCRIPTOR.get())
        with HOST.host_lock(self.root):pass

    def test_update_waits_for_a_background_check_but_not_for_a_protected_hold(self):
        held, release = threading.Event(), threading.Event()

        def background_check():
            with HOST.host_lock(self.root):
                held.set()
                release.wait(5)

        worker = threading.Thread(target=background_check)
        worker.start()
        self.assertTrue(held.wait(5))
        with (mock.patch.object(HOST, 'UPDATE_LOCK_WAIT', 0), self.assertRaisesRegex(ValueError, 'in progress'),
              HOST.host_lock_lease(self.root)):
            self.fail('The lock was not exclusive')
        threading.Timer(0.25, release.set).start()
        with HOST.host_lock_lease(self.root), self.assertRaisesRegex(ValueError, 'in progress'), HOST.host_lock(self.root):
            self.fail('The update lease was not exclusive')
        worker.join()
        with (mock.patch.object(HOST, 'require_no_capture_fence', side_effect=ValueError('capture hold')) as fence,
              self.assertRaisesRegex(ValueError, 'capture hold'), HOST.host_lock_lease(self.root)):
            self.fail('Capture hold was bypassed')
        self.assertEqual(fence.call_count, 1)

    def test_start_requires_enrollment_and_uses_final_pinned_override(self):
        calls = []

        def fake_docker(context, arguments, root):
            calls.append(arguments)
            return subprocess.CompletedProcess(arguments, 0, '')

        with mock.patch.object(HOST, "docker", side_effect=fake_docker), mock.patch.object(
            HOST, "current_core", return_value=HEALTHY
        ):
            with self.assertRaisesRegex(ValueError, "not enrolled"):
                HOST.execute(self.root, MANIFEST, "runtipi-test", "start", str(self.root))
            self.assertFalse(any("up" in command for command in calls))
            HOST.execute(self.root, MANIFEST, "runtipi-test", "enroll", str(self.root))
            result = HOST.execute(self.root, MANIFEST, "runtipi-test", "start", str(self.root))

        self.assertEqual(result["result"], "healthy")
        up = next(command for command in calls if "up" in command)
        self.assertEqual(up[-2:], ["runtipi", "runtipi-reverse-proxy"])
        self.assertEqual(up[up.index("--pull") + 1], "never")
        self.assertIn(str(self.root / "orbis-compose.yml"), up)
        self.assertLess(up.index(str(self.root / "docker-compose.yml")), up.index(str(self.root / "orbis-compose.yml")))
        self.assertNotIn("--remove-orphans", up)

        (self.root / ".env").write_text("changed setting\n")
        with mock.patch.object(HOST, "docker", side_effect=fake_docker), mock.patch.object(
            HOST, "current_core", return_value=HEALTHY
        ):
            with self.assertRaisesRegex(ValueError, "changed since enrollment"):
                HOST.execute(self.root, MANIFEST, "runtipi-test", "start", str(self.root))
        self.assertEqual(sum("up" in command for command in calls), 1)

    def test_stop_refuses_unexpected_core_image(self):
        with mock.patch.object(HOST, "docker", return_value=subprocess.CompletedProcess([], 0)), mock.patch.object(
            HOST, "current_core", return_value=HEALTHY
        ):
            HOST.execute(self.root, MANIFEST, "runtipi-test", "enroll", str(self.root))
        with mock.patch.object(HOST, "docker", return_value=subprocess.CompletedProcess([], 0, '')) as docker, mock.patch.object(
            HOST, "current_core", return_value={**HEALTHY, "image": "ghcr.io/runtipi/runtipi:v4.10.1"}
        ):
            with self.assertRaisesRegex(ValueError, "unexpected image"):
                HOST.execute(self.root, MANIFEST, "runtipi-test", "stop", str(self.root))
        self.assertFalse(any("stop" in call.args[1] for call in docker.call_args_list))

    def test_stop_confirms_the_core_exited(self):
        with mock.patch.object(HOST, "docker", return_value=subprocess.CompletedProcess([], 0)), mock.patch.object(
            HOST, "current_core", return_value=HEALTHY
        ):
            HOST.execute(self.root, MANIFEST, "runtipi-test", "enroll", str(self.root))
        with mock.patch.object(HOST, "docker", return_value=subprocess.CompletedProcess([], 0, '')) as docker, mock.patch.object(
            HOST, "current_core", side_effect=[HEALTHY, {**HEALTHY, "state": "exited"}]
        ):
            result = HOST.execute(self.root, MANIFEST, "runtipi-test", "stop", str(self.root))
        self.assertEqual(result["result"], "stopped")
        stop = next(call.args[1] for call in docker.call_args_list if "stop" in call.args[1])
        self.assertEqual(stop[-2:], ["runtipi-reverse-proxy", "runtipi"])

    def protected_fixture(self, *, running=False):
        ids = {name: str(index) * 64 for index, name in enumerate(HOST.CORE_SERVICES, 1)}
        retained = 'a' * 64
        settings, rows, actions = {}, {}, []

        def state(active, healthy):
            value = {'Status': 'running' if active else 'exited', 'Running': active, 'Pid': 19 if active else 0,
                     'Paused': False, 'Restarting': False, 'Dead': False}
            if healthy:
                value['Health'] = {'Status': 'healthy' if active else 'starting'}
            return value

        for name, identifier in ids.items():
            reference = IMAGE if name == 'runtipi' else 'fixture/' + name
            settings[name] = {'container_name': name, 'image': reference}
            rows[identifier] = {'Name': '/' + name, 'Id': identifier, 'Image': 'sha256:' + identifier,
                'Config': {'Image': reference, 'Labels': {'com.docker.compose.project': 'runtipi',
                        'com.docker.compose.service': name, 'com.docker.compose.oneoff': 'False',
                        'com.docker.compose.config-hash': 'fixture', 'com.docker.compose.project.working_dir': str(self.root)}},
                'State': state(running, name in ('runtipi', 'runtipi-db'))}
        settings['runtipi']['depends_on'] = {'runtipi-db': {'condition': 'service_healthy'},
                                              'runtipi-queue': {'condition': 'service_started'}}
        settings['runtipi-reverse-proxy']['depends_on'] = {'runtipi': {'condition': 'service_healthy'}}
        rows[retained] = {**rows[ids['runtipi']], 'Id': retained, 'Name': '/runtipi-origin-prior-' + 'b' * 32,
                          'State': state(False, True)}
        record = {'id': retained, 'imageId': rows[retained]['Image'], 'startedAt': 'test-start', 'finishedAt': 'test-stop'}
        proof = mock.Mock(return_value=[record])
        authority = mock.Mock()
        authority.OriginAppStorageRetention.return_value.snapshot = proof
        authority._origin_definition.side_effect = lambda raw: json.dumps(raw['Config'], sort_keys=True)

        def docker(context, arguments, root):
            if arguments[:2] == ['container', 'ls']:
                self.assertNotIn('label=com.docker.compose.config-hash', arguments)
                output = '\n'.join(rows)
            elif arguments[:2] == ['container', 'inspect']:
                if arguments[3] == '{{json .State}}':
                    output = json.dumps(rows[arguments[-1]]['State'])
                else:
                    output = '\n'.join(json.dumps(rows[identifier]) for identifier in arguments[4:])
            elif arguments[:2] == ['image', 'inspect']:
                output = json.dumps(next(row['Image'] for row in rows.values() if row['Config']['Image'] == arguments[-1]))
            elif arguments[0] == 'info':
                output = json.dumps('fixture-daemon')
            elif arguments[0] == 'compose' and arguments[-3:] == ['config', '--format', 'json']:
                output = json.dumps({'services': settings})
            elif arguments[0] in ('start', 'stop'):
                command, identifier = arguments
                self.assertIn(identifier, ids.values())
                actions.append((command, identifier))
                name = rows[identifier]['Name'][1:]
                rows[identifier]['State'] = state(command == 'start', name in ('runtipi', 'runtipi-db'))
                output = identifier
            else:
                self.fail(f'unexpected lifecycle operation {arguments}')
            return subprocess.CompletedProcess(arguments, 0, output)

        self.enterContext(mock.patch.object(HOST, 'docker', side_effect=docker))
        self.enterContext(mock.patch.object(HOST, 'load_script', return_value=authority))
        self.enterContext(mock.patch.object(HOST, 'current_core', side_effect=lambda *_: {
            **HEALTHY, 'state': rows.get(ids['runtipi'], {'State': {'Status': 'absent'}})['State']['Status']}))
        HOST.write_state(self.root, HOST.installation_fingerprint(self.root, MANIFEST, 'runtipi-test'))
        return ids, retained, rows, actions, proof, settings

    def protected_operation(self, action):
        with HOST.host_lock(self.root):
            return HOST.execute(self.root, MANIFEST, 'runtipi-test', action, str(self.root))

    def test_paired_start_runs_exact_dependency_ids_and_preserves_origin_prior(self):
        ids, retained, rows, actions, _, _ = self.protected_fixture()
        self.assertEqual(self.protected_operation('start')['result'], 'healthy')
        self.assertEqual(actions, [('start', ids[name]) for name in HOST.CORE_SERVICES])
        self.assertEqual(rows[retained]['State']['Status'], 'exited')
        self.assertEqual(self.protected_operation('start')['result'], 'healthy')
        self.assertEqual(actions, [('start', ids[name]) for name in HOST.CORE_SERVICES])

    def test_paired_stop_runs_only_exact_proxy_and_main_ids(self):
        ids, retained, rows, actions, _, _ = self.protected_fixture(running=True)
        self.assertEqual(self.protected_operation('stop')['result'], 'stopped')
        self.assertEqual(actions, [('stop', ids['runtipi-reverse-proxy']), ('stop', ids['runtipi'])])
        self.assertEqual(rows[retained]['State']['Status'], 'exited')
        self.assertEqual(rows[ids['runtipi-db']]['State']['Status'], 'running')
        self.assertEqual(rows[ids['runtipi-queue']]['State']['Status'], 'running')

    def test_paired_start_refuses_unmatched_foreign_or_missing_main(self):
        ids, retained, rows, actions, proof, _ = self.protected_fixture()
        known = proof.return_value
        proof.return_value = []
        with self.assertRaisesRegex(ValueError, 'exact Orbis'):
            self.protected_operation('start')
        proof.return_value = known
        rows['b' * 64] = {**rows[retained], 'Id': 'b' * 64, 'Name': '/foreign-stopped-controller'}
        with self.assertRaisesRegex(ValueError, 'exact Orbis'):
            self.protected_operation('start')
        labels = {**rows['b' * 64]['Config']['Labels']}
        labels.pop('com.docker.compose.config-hash')
        rows['b' * 64]['Config'] = {**rows['b' * 64]['Config'], 'Labels': labels}
        with self.assertRaisesRegex(ValueError, 'service membership'):
            self.protected_operation('start')
        rows.pop('b' * 64)
        rows.pop(ids['runtipi'])
        with self.assertRaisesRegex(ValueError, 'exact Orbis'):
            self.protected_operation('start')
        self.assertEqual(actions, [])

    def test_paired_start_refuses_changing_proof_before_next_service(self):
        ids, _, _, actions, proof, _ = self.protected_fixture()
        record = proof.return_value
        proof.side_effect = [record, record, []]
        with self.assertRaisesRegex(ValueError, 'exact Orbis'):
            self.protected_operation('start')
        self.assertEqual(actions, [('start', ids['runtipi-db'])])

    def test_paired_start_refuses_an_unreconciled_dependency_before_starting(self):
        _, _, _, actions, _, settings = self.protected_fixture()
        settings['runtipi']['depends_on']['outside'] = {'condition': 'service_started'}
        with self.assertRaisesRegex(ValueError, 'exact Orbis'):
            self.protected_operation('start')
        self.assertEqual(actions, [])


if __name__ == "__main__":
    unittest.main()
