#!/usr/bin/python3 -B
"""Unit tests for scripts/orbis-normalize-compose.py."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock


def _load_normalizer():
    path = Path(__file__).resolve().with_name("orbis-normalize-compose.py")
    spec = importlib.util.spec_from_file_location("orbis_normalize_compose", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


NORM = _load_normalizer()


class NormalizeComposeTests(unittest.TestCase):
    def test_json_compose_removes_queue_service_and_dependency_idempotently(self):
        doc = {
            "x-orbis-proxy-host-identity": {"schema": "orbis.proxy-identity.v1"},
            "services": {
                "runtipi": {
                    "image": "ghcr.io/twentylines/orbis@sha256:abc",
                    "depends_on": {
                        "runtipi-db": {"condition": "service_healthy"},
                        "runtipi-queue": {"condition": "service_started"},
                    },
                    "environment": {
                        "NODE_ENV": "production",
                        "RABBITMQ_HOST": "runtipi-queue",
                        "RABBITMQ_PASSWORD": "secret",
                    },
                },
                "runtipi-db": {"image": "postgres@sha256:def", "networks": ["tipi_core_network"]},
                "runtipi-queue": {"image": "rabbitmq@sha256:123", "networks": ["tipi_core_network"]},
                "runtipi-reverse-proxy": {"image": "traefik@sha256:456", "ports": ["80:80", "443:443"]},
            },
        }
        updated, changes = NORM.normalize_compose_document(doc)
        self.assertNotIn("runtipi-queue", updated["services"])
        self.assertEqual(updated["services"]["runtipi"]["depends_on"], {"runtipi-db": {"condition": "service_healthy"}})
        self.assertEqual(updated["services"]["runtipi"]["environment"], {"NODE_ENV": "production"})
        self.assertEqual(updated["services"]["runtipi-reverse-proxy"]["ports"], ["80:80", "443:443"])
        self.assertEqual(updated["x-orbis-proxy-host-identity"], doc["x-orbis-proxy-host-identity"])
        self.assertGreaterEqual(len(changes), 3)

        second, second_changes = NORM.normalize_compose_document(updated)
        self.assertEqual(second, updated)
        self.assertEqual(second_changes, [])

    def test_adopted_runtipi_yaml_removes_queue_with_5672_port_and_preserves_rest(self):
        yaml_input = (
            "services:\n"
            "  runtipi-reverse-proxy:\n"
            "    image: traefik:v3.7\n"
            "    ports:\n"
            "      - 80:80\n"
            "      - 443:443\n"
            "  runtipi-db:\n"
            "    image: postgres:14\n"
            "  runtipi-queue:\n"
            "    image: rabbitmq:4-alpine\n"
            "    ports:\n"
            "      - 127.0.0.1:5672:5672\n"
            "    environment:\n"
            "      RABBITMQ_DEFAULT_USER: tipi\n"
            "  runtipi:\n"
            "    image: ghcr.io/twentylines/orbis:v0.9.15-beta.1\n"
            "    depends_on:\n"
            "      runtipi-db:\n"
            "        condition: service_healthy\n"
            "      runtipi-queue:\n"
            "        condition: service_started\n"
            "    environment:\n"
            "      POSTGRES_PASSWORD: keep\n"
            "      RABBITMQ_HOST: runtipi-queue\n"
            "networks:\n"
            "  tipi_main_network:\n"
            "    driver: bridge\n"
        )
        cleaned, changes = NORM.normalize_yaml_text(yaml_input)
        self.assertNotIn("runtipi-queue", cleaned)
        self.assertNotIn("5672", cleaned)
        self.assertNotIn("RABBITMQ_HOST", cleaned)
        self.assertIn("runtipi-db:", cleaned)
        self.assertIn("POSTGRES_PASSWORD: keep", cleaned)
        self.assertIn("tipi_main_network:", cleaned)
        self.assertTrue(changes)

        again, changes2 = NORM.normalize_yaml_text(cleaned)
        self.assertEqual(again, cleaned)
        self.assertEqual(changes2, [])

    def test_read_only_app_drift_scan_flags_non_exposed_acme_without_mutating(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app_dir = root / "apps" / "migrated" / "immich"
            app_dir.mkdir(parents=True)
            (app_dir / "config.json").write_text(json.dumps({"exposed": False}))
            compose_body = "services:\n  immich:\n    labels:\n      traefik.http.routers.immich.tls.certresolver: myresolver\n"
            (app_dir / "docker-compose.yml").write_text(compose_body)

            exposed_dir = root / "apps" / "migrated" / "jellyfin"
            exposed_dir.mkdir(parents=True)
            (exposed_dir / "config.json").write_text(json.dumps({"exposed": True}))
            (exposed_dir / "docker-compose.yml").write_text(compose_body)

            advisories = NORM.scan_app_compose_drift(root)
            self.assertEqual(len(advisories), 1)
            self.assertEqual(advisories[0]["app"], "migrated/immich")
            self.assertEqual(advisories[0]["issue"], "stale-acme-certresolver")
            self.assertEqual((app_dir / "docker-compose.yml").read_text(), compose_body)


class NormalizeTransactionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        (self.root / '.env').write_text('POSTGRES_DBNAME=orbis_restore_db\nPOSTGRES_USERNAME=tipi\n')
        self.compose = self.root / 'docker-compose.yml'
        self.original = json.dumps({'services': {
            'runtipi': {'image': 'orbis', 'depends_on': {'runtipi-queue': {'condition': 'service_started'}}},
            'runtipi-db': {'image': 'postgres'}, 'runtipi-queue': {'image': 'rabbitmq'},
            'runtipi-reverse-proxy': {'image': 'traefik'},
        }}).encode()
        self.compose.write_bytes(self.original)
        self.enrollment = self.root / '.orbis-host-state.json'
        self.enrolled = {'schema': 'orbis.host.v1', 'tag': 'v0.9.15-beta.1', 'files': {
            'docker-compose.yml': hashlib.sha256(self.original).hexdigest(), '.env': 'e' * 64}}
        self.enrollment.write_text(json.dumps(self.enrolled))
        self.states = {'runtipi': 'exited', 'runtipi-db': 'running', 'runtipi-queue': 'running'}
        self.cid = 'c' * 64
        self.calls = []
        self.queues = []
        self.connections = []
        self.exists = 't'
        self.count = '0'
        self.failure = None
        self.backend = 'postgres.v1'
        self.inherited = {}
        self.state = self.root / 'state'
        self.enterContext(mock.patch.object(NORM._CLI, 'STATE', self.state))
        self.enterContext(mock.patch.object(NORM._CLI, 'STATE_OWNER', os.geteuid()))
        self.enterContext(mock.patch.object(NORM._CLI, '_norm_docker', side_effect=self.docker))

    def assert_enrolled(self):
        digest = hashlib.sha256(self.compose.read_bytes()).hexdigest()
        self.assertEqual(json.loads(self.enrollment.read_bytes()),
                         {**self.enrolled, 'files': {**self.enrolled['files'], 'docker-compose.yml': digest}})

    def docker(self, ctx, args, cwd=None, timeout=30):
        self.calls.append(args)
        if args[0] == self.failure:
            return subprocess.CompletedProcess(args, 1, '', 'simulated failure')
        if args[:2] == ['container', 'inspect']:
            name = args[2]
            if name not in self.states:
                return subprocess.CompletedProcess(args, 1, '', 'Error: No such container: ' + name)
            labels = {'com.docker.compose.project': 'runtipi', 'com.docker.compose.service': name,
                      'com.docker.compose.project.working_dir': str(self.root)}
            identity = {'runtipi': 'a' * 64, 'runtipi-db': 'b' * 64, 'runtipi-queue': self.cid}[name]
            result = [{'Id': identity, 'Name': '/' + name, 'State': {'Status': self.states[name]},
                       'Image': 'sha256:1', 'Config': {'Labels': labels, 'Image': 'orbis'}}]
        elif args[:2] == ['image', 'inspect']:
            result = [{'Id': 'sha256:1', 'Config': {'Labels': {'io.orbis.queue.backend': self.backend}}}]
        elif args[0] == 'compose':
            result = json.loads(Path(args[args.index('-f') + 1]).read_bytes())
            if self.inherited:
                result['services']['runtipi']['environment'] = dict(self.inherited)
        elif args[0] == 'exec' and args[1] == 'b' * 64:
            self.assertEqual(args[args.index('-d') + 1], 'orbis_restore_db')
            result = self.exists if 'to_regclass' in args[-1] else self.count
        elif args[:3] == ['exec', self.cid, 'rabbitmqctl']:
            result = {'list_vhosts': [{'name': '/'}], 'list_queues': self.queues, 'list_connections': self.connections,
                      'resume_listeners': '', 'suspend_listeners': '', 'await_startup': ''}[args[4] if args[3] == '-q' else args[3]]
        elif args[0] in ('stop', 'start', 'rm'):
            self.assertEqual(args[1], self.cid)
            if args[0] == 'rm':
                self.assertEqual(self.states.pop('runtipi-queue'), 'exited')
                if self.failure == 'lost-rm-reply':
                    raise subprocess.TimeoutExpired(args, timeout)
            else:
                self.states['runtipi-queue'] = 'running' if args[0] == 'start' else 'exited'
            result = self.cid
        else:
            raise AssertionError(args)
        return subprocess.CompletedProcess(args, 0, result if isinstance(result, str) else json.dumps(result), '')

    def test_drain_and_idempotent_cutover_with_or_without_queue_table(self):
        self.exists = 'f'
        self.assertTrue(NORM.normalize_installation(self.root, dry_run=True)['needsNormalization'])
        self.assertFalse(self.state.exists())
        result = NORM.normalize_installation(self.root)
        self.assertTrue(result['retiredContainer'])
        self.assertFalse(result['needsNormalization'])
        self.assertEqual(Path(result['backupPath']).read_bytes(), self.original)
        self.assertNotIn(b'runtipi-queue', self.compose.read_bytes())
        self.assertFalse(any('FROM public.orbis_queue_jobs' in call[-1] for call in self.calls))
        self.assertFalse(NORM.normalize_installation(self.root)['applied'])

    def test_refuses_busy_or_unknown_drain_and_restores_listeners(self):
        for queues in (None, '', [{}], [{'name': 'app', 'messages_ready': 0, 'messages_unacknowledged': 1, 'consumers': 0}]):
            self.queues = queues
            with self.subTest(queues=queues), self.assertRaises((RuntimeError, ValueError)):
                NORM.normalize_installation(self.root)
            self.assertIn('resume_listeners', self.calls[-1])
        self.queues = []
        self.connections = [{'name': 'publisher'}]
        with self.assertRaisesRegex(RuntimeError, 'connected clients'):
            NORM.normalize_installation(self.root)
        self.assertFalse(any(a[0] in ('stop', 'rm') for a in self.calls))
        self.assertEqual(self.compose.read_bytes(), self.original)

    def test_failed_preflight_never_stops_a_service(self):
        for field, value in [('failure', 'compose'), ('count', '1'), ('exists', 'unknown'), ('backend', None)]:
            with self.subTest(field=field), mock.patch.object(self, field, value), self.assertRaises(RuntimeError):
                NORM.normalize_installation(self.root)
        for service, state in [('runtipi', 'running'), ('runtipi-queue', 'exited')]:
            with mock.patch.dict(self.states, {service: state}), self.assertRaises(RuntimeError):
                NORM.normalize_installation(self.root)
        self.assertFalse(any(a[0] in ('stop', 'rm') for a in self.calls))
        self.assertEqual(self.compose.read_bytes(), self.original)

    def test_stop_and_remove_failures_restore_both_compose_and_broker(self):
        for self.failure in ('stop', 'rm'):
            with self.subTest(action=self.failure), self.assertRaisesRegex(RuntimeError, 'simulated failure'):
                NORM.normalize_installation(self.root)
            self.assertEqual(self.compose.read_bytes(), self.original)
            self.assertEqual(self.states['runtipi-queue'], 'running')
            self.assertFalse(list(self.state.glob('normalize-*.json')))
            self.assert_enrolled()
            self.assertIn('resume_listeners', self.calls[-1])
        self.assertIn(['start', self.cid], self.calls)

    def test_lost_removal_reply_preserves_the_committed_layout(self):
        self.failure = 'lost-rm-reply'
        result = NORM.normalize_installation(self.root)
        self.assertTrue(result['retiredContainer'])
        self.assertNotIn(b'runtipi-queue', self.compose.read_bytes())
        self.assertEqual(Path(result['backupPath']).read_bytes(), self.original)
        self.assertNotIn(['start', self.cid], self.calls)
        self.assert_enrolled()

    def test_retirement_keeps_the_installation_enrolled(self):
        NORM.normalize_installation(self.root)
        self.assertNotIn(b'runtipi-queue', self.compose.read_bytes())
        self.assert_enrolled()
        self.assertEqual(self.enrollment.stat().st_mode & 0o777, 0o600)

    def test_unenrolled_or_sealed_compose_is_refused_before_touching_the_broker(self):
        changed = {**self.enrolled, 'files': {**self.enrolled['files'], 'docker-compose.yml': 'f' * 64}}
        for state, message in ((changed, 'since Orbis enrolled'), ({'schema': 'retained'}, 'RabbitMQ was kept')):
            self.enrollment.write_text(json.dumps(state))
            with self.subTest(message=message), self.assertRaisesRegex(RuntimeError, message):
                NORM.normalize_installation(self.root)
            self.assertEqual(json.loads(self.enrollment.read_bytes()), state)
        self.assertFalse(any(a[0] in ('stop', 'rm') or 'suspend_listeners' in a for a in self.calls))
        self.assertEqual(self.compose.read_bytes(), self.original)

    def test_power_loss_between_compose_and_enrollment_is_recovered(self):
        cli = NORM._CLI
        for removed in (False, True):
            with (self.subTest(removed=removed), mock.patch.object(cli, '_enroll_compose', side_effect=KeyboardInterrupt),
                  self.assertRaises(KeyboardInterrupt)):
                NORM.normalize_installation(self.root)
            if removed:
                self.compose.write_bytes((json.dumps(cli.normalize_compose_document(json.loads(self.original))[0], indent=2) + '\n').encode())
                self.states.pop('runtipi-queue')
            cli.recover_legacy_queue(self.root, 'default')
            self.assert_enrolled()
            self.assertEqual('runtipi-queue' in self.states, not removed)
            self.assertFalse(list(self.state.glob('normalize-*.json')))
        cli.recover_legacy_queue(self.root, 'default')

    def test_live_retirement_leaves_the_dashboard_running(self):
        self.states['runtipi'], self.count = 'running', '1'
        self.assertTrue(NORM._CLI.retire_legacy_queue(self.root, 'default')['retiredContainer'])
        self.assertNotIn(b'runtipi-queue', self.compose.read_bytes())
        self.assertEqual(self.states, {'runtipi': 'running', 'runtipi-db': 'running'})
        self.assertFalse(NORM._CLI.retire_legacy_queue(self.root, 'default')['applied'])

    def test_broker_settings_inherited_from_env_file_do_not_block_retirement(self):
        self.inherited = {'RABBITMQ_HOST': 'runtipi-queue', 'RABBITMQ_PASSWORD': 'fixture', 'TZ': 'UTC'}
        self.assertTrue(NORM.normalize_installation(self.root)['retiredContainer'])

    def test_incomplete_edit_is_refused_before_touching_the_broker(self):
        for remaining in ('service', 'dependency'):
            document = json.loads(self.original)
            if remaining == 'service':
                del document['services']['runtipi']['depends_on']
            else:
                del document['services']['runtipi-queue']
            real = NORM._CLI.normalize_compose_document
            results = [real(json.loads(self.original)), (document, ['partial'])]
            with (self.subTest(remaining=remaining),
                  mock.patch.object(NORM._CLI, 'normalize_compose_document', side_effect=[*results, *results]),
                  self.assertRaisesRegex(RuntimeError, 'still refers to RabbitMQ')):
                NORM.normalize_installation(self.root)
        self.assertFalse(any(a[0] in ('stop', 'rm') for a in self.calls))

    def test_live_retirement_keeps_a_broker_that_is_or_could_be_needed(self):
        self.states['runtipi'], self.count = 'running', '1'
        busy = [{'name': 'app', 'messages_ready': 1, 'messages_unacknowledged': 0, 'consumers': 0}]
        for field, value in [('backend', None), ('count', '0'), ('queues', busy), ('connections', [{'name': 'old'}])]:
            with self.subTest(field=field), mock.patch.object(self, field, value), self.assertRaises(RuntimeError):
                NORM._CLI.retire_legacy_queue(self.root, 'default')
        with mock.patch.dict(self.states, {'runtipi': 'exited'}), self.assertRaises(RuntimeError):
            NORM._CLI.retire_legacy_queue(self.root, 'default')
        self.assertFalse(any(a[0] in ('stop', 'rm') for a in self.calls))
        self.assertEqual(self.compose.read_bytes(), self.original)

    def test_command_lock_blocks_apply_but_allows_review(self):
        with NORM._CLI.command_lock('start'):
            with self.assertRaisesRegex(RuntimeError, 'Another Orbis command'):
                NORM.normalize_installation(self.root)
            self.assertTrue(NORM.normalize_installation(self.root, dry_run=True)['needsNormalization'])
        self.assertFalse(any(a[0] in ('stop', 'rm') for a in self.calls))

    def test_interruption_reconciles_before_retry_and_never_restarts_another_container(self):
        self.failure = 'rm'
        with mock.patch.object(NORM._CLI, '_recover_normalization', side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            NORM.normalize_installation(self.root)
        self.assertTrue(NORM.normalize_installation(self.root, dry_run=True)['recoveryRequired'])
        self.assertEqual(self.states['runtipi-queue'], 'exited')
        with mock.patch.object(self, 'cid', 'd' * 64), self.assertRaisesRegex(RuntimeError, 'identity changed'):
            NORM.normalize_installation(self.root)
        self.assertNotIn(['start', 'd' * 64], self.calls)
        self.failure = None
        self.assertTrue(NORM.normalize_installation(self.root)['applied'])
        self.assertIn(['start', self.cid], self.calls)


if __name__ == "__main__":
    unittest.main()
