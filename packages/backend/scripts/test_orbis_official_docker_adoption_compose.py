"""Focused local contracts; no Docker or PostgreSQL process is started."""
import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

import test_orbis_official_docker_adoption as base

spec = importlib.util.spec_from_file_location('compose_adoption', Path(__file__).with_name('orbis-official-docker-adoption-compose.py'))
subject = importlib.util.module_from_spec(spec)
spec.loader.exec_module(subject)
single = base.subject
PG = 'docker.io/library/postgres@sha256:' + '5' * 64
DB = '6' * 64


def review_rows():
    return [{'sourceId': base.ORIGINAL, 'sourceType': 'bind', 'service': 'web', 'containerPath': '/ota-data'},
            {'sourceId': DB, 'sourceType': 'volume', 'service': 'database', 'sourceName': subject.VOLUME, 'containerPath': subject.PG_PATH},
            {'sourceId': DB, 'sourceType': 'bind', 'service': 'database', 'containerPath': subject.PG_RUNTIME}]


class Runtime(base.Runtime):
    def __init__(self, root):
        super().__init__(root)
        self.sql_rows = {'original': 'a' * 32}

    def run(self, command, **kwargs):
        self.calls.append(('command', command))
        if command[1:4] == ['exec', 'runtipi-db', 'id']:
            return '70'
        if command[1:3] == ['ps', '-aq'] or command[1:3] == ['network', 'ls']:
            return ''
        if command[1:3] == ['volume', 'ls']:
            return ''
        if command[1:3] == ['image', 'inspect']:
            return json.dumps({'id': 'sha256:' + '7' * 64, 'digests': [PG], 'os': 'linux', 'arch': 'arm64'})
        if 'exec' in command and 'psql' in command:
            return '\n'.join(sorted(f'{key}:{value}' for key, value in self.sql_rows.items()))
        if 'exec' in command and 'stat' in command:
            return f'0:{single.os.getegid()}:640'
        if 'exec' in command and 'cat' in command:
            return (self.WORK / subject.CASE / 'original-data/marker').read_text()
        if command[1:3] == ['ps', '-q']:
            return ''
        if 'ps' in command and '--no-trunc' in command:
            return base.ORIGINAL
        return ''

    def http(self, method, route, **kwargs):
        result, cookies = super().http(method, route, **kwargs)
        if route.endswith('/review'):
            result['storage'] = review_rows()
        return result, cookies


class ComposeContracts(unittest.TestCase):
    def setUp(self):
        temp = Path(__file__).parent / '.test-tmp'
        temp.mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=temp)
        self.addCleanup(self.temporary.cleanup)
        self.runtime = Runtime(Path(self.temporary.name))
        self.helper = base.Helper()
        ownership_patch = patch.object(subject.os, 'chown')
        self.chown = ownership_patch.start()
        self.addCleanup(ownership_patch.stop)

    def adapter(self, reference=PG):
        with patch.object(single, 'inspect', return_value={'reference': reference, 'image': 'sha256:' + '7' * 64}):
            return subject.ComposeAdapter(self.runtime, single, architecture='arm64')

    def test_installed_immutable_platform_postgres_reference(self):
        adapter = self.adapter()
        self.assertEqual(adapter.postgres, PG)
        self.assertEqual(adapter.postgres_arch, 'arm64')
        with self.assertRaisesRegex(base.Refused, 'immutable-pin'):
            self.adapter('postgres:14')
        with patch.object(single, 'inspect', return_value={'reference': PG, 'image': 'sha256:' + '7' * 64}):
            with self.assertRaisesRegex(base.Refused, 'platform-image-binding'):
                subject.ComposeAdapter(self.runtime, single, architecture='amd64')

    def test_two_services_named_original_and_bind_target_do_not_overlap(self):
        adapter = self.adapter()
        package = adapter.compose(1, self.runtime.IMAGE + '@' + base.SOURCE[2], 'a' * 32)
        self.assertEqual(set(package['services']), {'web', 'database'})
        target_database = package['services']['database']['volumes'][:]
        adapter.original_compose(self.runtime, package, self.runtime.WORK)
        self.assertEqual(target_database, ['${APP_DATA_DIR}/postgres:' + subject.PG_PATH,
                                         '${APP_DATA_DIR}/postgres-runtime:' + subject.PG_RUNTIME])
        self.assertEqual(package['services']['database']['volumes'], ['pgdata:' + subject.PG_PATH,
                         str(self.runtime.WORK / 'original-postgres-runtime') + ':' + subject.PG_RUNTIME])
        self.assertEqual(package['volumes']['pgdata']['name'], subject.VOLUME)
        self.assertEqual(package['networks'][single.PRIVATE_NETWORK], {'driver': 'bridge', 'internal': True})
        self.assertEqual(package['services']['database']['image'], PG)
        self.assertEqual(package['services']['database']['command'], ['postgres'])
        self.assertEqual(package['services']['database']['environment'], {'POSTGRES_DB': 'adoption', 'POSTGRES_HOST_AUTH_METHOD': 'trust'})
        self.assertNotIn('entrypoint', package['services']['database'])
        self.assertNotIn('ports', package['services']['database'])
        self.assertIn("createServer((q,s)=>s.end(f.readFileSync('/ota-data/marker')))",
                      package['services']['web']['command'][0])
        self.assertIn(".listen(3000,'0.0.0.0')", package['services']['web']['command'][0])

    def test_catalogue_package_database_unchanged_across_web_update(self):
        adapter = self.adapter()
        first = adapter.compose(1, self.runtime.IMAGE + '@' + base.SOURCE[2], 'a' * 32)
        second = adapter.compose(2, self.runtime.IMAGE + '@' + base.TARGET[2], 'a' * 32)
        self.assertEqual(first['services']['database'], second['services']['database'])
        self.assertNotEqual(first['services']['web']['image'], second['services']['web']['image'])

    def test_both_database_revisions_keep_stock_socket_entrypoint_and_pgdata(self):
        adapter = self.adapter()
        for version, pin in ((1, base.SOURCE), (2, base.TARGET)):
            with self.subTest(version=version):
                package = adapter.compose(version, self.runtime.IMAGE + '@' + pin[2], 'a' * 32)
                database = package['services']['database']
                self.assertEqual(database['image'], PG)
                self.assertEqual(database['command'], ['postgres'])
                self.assertNotIn('entrypoint', database)
                self.assertEqual(database['environment'], {'POSTGRES_DB': 'adoption', 'POSTGRES_HOST_AUTH_METHOD': 'trust'})
                self.assertEqual(database['volumes'], ['${APP_DATA_DIR}/postgres:' + subject.PG_PATH,
                                                      '${APP_DATA_DIR}/postgres-runtime:' + subject.PG_RUNTIME])
                self.assertEqual(database['networks'], [single.PRIVATE_NETWORK])
                self.assertEqual(package['networks'][single.PRIVATE_NETWORK], {'driver': 'bridge', 'internal': True})
                self.assertNotIn('ports', database)

    def test_readiness_and_sql_keep_stock_local_socket_client_defaults(self):
        adapter = self.adapter()
        with patch.object(self.runtime, 'run', return_value='') as invoke:
            adapter.ready(self.runtime, DB)
            adapter.sql(self.runtime, DB, 'SELECT 1;')
        calls = [call.args[0] for call in invoke.call_args_list]
        self.assertEqual(calls[0], ['docker', 'exec', DB, 'sh', '-c', 'test "$(cat /proc/1/comm)" = postgres'])
        self.assertEqual(calls[1], ['docker', 'exec', DB, 'pg_isready', '-U', 'postgres', '-d', 'adoption'])
        self.assertEqual(calls[2], ['docker', 'exec', DB, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
                                   '-U', 'postgres', '-d', 'adoption', '-c', 'SELECT 1;'])

    def stopped_source(self):
        adapter = self.adapter()
        directory = self.runtime.WORK / 'original-postgres-runtime'
        directory.mkdir()
        directory.chmod(0o3775)
        info = directory.lstat()
        adapter.original_runtime = directory
        adapter.original_runtime_identity = (info.st_dev, info.st_ino)
        adapter.postgres_owner = (info.st_uid, info.st_gid)
        return adapter, directory

    def test_stopped_source_copies_an_ordinary_owned_directory_and_marker(self):
        adapter, directory = self.stopped_source()
        adapter.prepare_stopped_source(self.runtime, 'a' * 32)
        info = directory.lstat()
        self.assertEqual((info.st_dev, info.st_ino), adapter.original_runtime_identity)
        self.assertEqual((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)), (*adapter.postgres_owner, 0o775))
        proof = directory / subject.PG_RUNTIME_MARKER
        self.assertEqual(list(directory.iterdir()), [proof])
        self.assertEqual(proof.read_text(), 'a' * 32)
        self.assertEqual(stat.S_IMODE(proof.lstat().st_mode), 0o640)

    def test_stopped_source_refuses_unexpected_contents_or_directory_identity(self):
        adapter, directory = self.stopped_source()
        unexpected = directory / '.s.PGSQL.5432.lock'
        unexpected.write_text('existing')
        with self.assertRaisesRegex(base.Refused, 'postgres-stopped-runtime-storage-refused'):
            adapter.prepare_stopped_source(self.runtime, 'a' * 32)
        self.assertEqual(unexpected.read_text(), 'existing')
        self.assertEqual(stat.S_IMODE(directory.lstat().st_mode), 0o3775)
        retained = directory.with_name('retained-source')
        os.rename(directory, retained)
        directory.mkdir()
        directory.chmod(0o3775)
        with self.assertRaisesRegex(base.Refused, 'postgres-stopped-runtime-storage-refused'):
            adapter.prepare_stopped_source(self.runtime, 'a' * 32)
        self.assertEqual(list(directory.iterdir()), [])
        self.assertEqual((retained / unexpected.name).read_text(), 'existing')

    def test_review_requires_both_original_services_and_named_volume(self):
        adapter = self.adapter()
        adapter.original_web, adapter.original_db = base.ORIGINAL, DB
        rows = review_rows()
        self.assertTrue(adapter.review_storage({'storage': rows}))
        self.assertFalse(adapter.review_storage({'storage': rows[:1]}))
        self.assertFalse(adapter.review_storage({'storage': [rows[0], {**rows[1], 'sourceName': 'other'}, rows[2]]}))
        self.assertFalse(adapter.review_storage({'storage': rows[:2]}))

    def test_missing_original_or_target_sql_rows_refuse(self):
        adapter = self.adapter()
        with patch.object(adapter, 'ready'):
            adapter.rows(self.runtime, DB, {'original': 'a' * 32})
            with self.assertRaisesRegex(base.Refused, 'postgres-row-readback'):
                adapter.rows(self.runtime, DB, {'original': 'a' * 32, 'target-only': 'b' * 32})
            self.runtime.sql_rows = {'target-only': 'b' * 32}
            with self.assertRaisesRegex(base.Refused, 'postgres-row-readback'):
                adapter.rows(self.runtime, DB, {'original': 'a' * 32, 'target-only': 'b' * 32})
        commands = [row[1] for row in self.runtime.calls if row[0] == 'command' and 'psql' in row[1]]
        self.assertTrue(all('ON_ERROR_STOP=1' in command and '-XqAt' in command for command in commands))

    def test_sql_write_is_insert_not_upsert_or_silent_reseed(self):
        adapter = self.adapter()
        adapter.managed_db, adapter.marker = DB, 'a' * 32
        with patch.object(adapter, 'rows') as readback:
            adapter.target_sql(self.runtime, 'b' * 32, write=True)
            self.assertEqual(readback.call_args.args[-1], {'original': 'a' * 32, 'target-only': 'b' * 32})
        sql = next(row[1][-1] for row in self.runtime.calls if row[0] == 'command' and 'psql' in row[1])
        self.assertEqual(sql, "INSERT INTO adoption_probe VALUES ('target-only','" + 'b' * 32 + "');")
        self.assertNotIn('CONFLICT', sql)

    def run_driver(self, *, sql_fail=False):
        adapter = self.adapter()
        adapter.original_web, adapter.original_db = base.ORIGINAL, DB
        controller = {'reference': self.runtime.IMAGE + '@' + base.TARGET[2], 'mounts': [], 'state': {'Running': False}}
        env = {**base.ENV, 'DRAFT_UPGRADE_CASE': subject.CASE}
        events = []
        def sql_check(runtime, extra, *, write=False):
            events.append(('sql', write))
            if sql_fail and not write:
                raise base.Refused('sql-after-update-failed')
        with patch.object(single.sys, 'platform', 'linux'), patch.object(single.os, 'geteuid', return_value=0), \
             patch.object(single, 'inspect', return_value=controller), \
             patch.object(self.helper, 'catalogue_fixture', base.fake_catalogue, create=True), \
             patch.object(single, 'discover', return_value=base.SOURCE_ID) as discovered, \
             patch.object(single, 'target_only'), patch.object(adapter, 'seed'), \
             patch.object(adapter, 'original_readback', return_value={'state': {'ExitCode': 0}}), \
             patch.object(adapter, 'prepare_stopped_source', side_effect=lambda *_: self.runtime.calls.append(('copyable-source',))), \
             patch.object(adapter, 'deployment', side_effect=lambda r,h,c,v,l,i,m: 'e'*64 if v==1 else 'f'*64), \
             patch.object(adapter, 'target_sql', side_effect=sql_check), patch.object(adapter, 'managed_stopped') as stopped:
            result = single.run(self.runtime, self.helper, 'private-session', base.SOURCE, base.TARGET, env, adapter=adapter)
            discovered.assert_called_once_with(self.runtime, 'private-session', base.ORIGINAL, count=2)
            stopped.assert_called_once_with(self.runtime)
        return result, events

    def test_shared_normal_lifecycle_backup_and_whole_original_return(self):
        result, events = self.run_driver()
        self.assertTrue(result['passed'])
        self.assertTrue(result['composePostgresAdoptionVerified'])
        self.assertEqual([task[1] for task in self.helper.tasks], ['install', 'start', 'update', 'restart', 'stop', 'start'])
        self.assertEqual(events, [('sql', True), ('sql', False), ('sql', False), ('sql', False)])
        calls = self.runtime.calls
        stopped = next(index for index, row in enumerate(calls) if row[0] == 'command' and row[1][-3:] == ['stop', '--timeout', '15'])
        copied = calls.index(('copyable-source',))
        reviewed = next(index for index, row in enumerate(calls) if row[0] == 'POST' and row[1].endswith('/review'))
        self.assertLess(stopped, copied)
        self.assertLess(copied, reviewed)
        commands = [row[1] for row in self.runtime.calls if row[0] == 'command']
        returned = [command for command in commands if command[-1:] == ['start']]
        self.assertEqual(len(returned), 1)
        self.assertIn('compose', returned[0])
        self.assertNotIn(base.ORIGINAL, returned[0])

    def test_sql_loss_after_update_keeps_failed_receipt_and_no_original_return(self):
        with self.assertRaisesRegex(base.Refused, 'sql-after-update-failed'):
            self.run_driver(sql_fail=True)
        receipt = json.loads((self.runtime.WORK / subject.CASE / 'receipt.private.json').read_text())
        self.assertFalse(receipt['passed'])
        self.assertEqual(receipt['phase'], 'normal-catalogue-update')
        self.assertFalse(any(row[0] == 'command' and row[1][-1:] == ['start'] for row in self.runtime.calls))


if __name__ == '__main__':
    unittest.main()
