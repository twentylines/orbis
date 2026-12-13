"""Stock runtime mount and bounded layer diagnostic contracts; no native Docker."""
import json
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import test_orbis_official_docker_adoption as base
import test_orbis_official_docker_adoption_compose as compose_base

single, compose = base.subject, compose_base.subject


class RuntimeStorageContracts(unittest.TestCase):
    def setUp(self):
        temp = Path(__file__).parent / '.test-tmp'
        temp.mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=temp)
        self.addCleanup(self.temporary.cleanup)
        self.runtime = compose_base.Runtime(Path(self.temporary.name))
        ownership_patch = patch.object(compose.os, 'chown')
        self.chown = ownership_patch.start()
        self.addCleanup(ownership_patch.stop)

    def adapter(self):
        with patch.object(single, 'inspect', return_value={'reference': compose_base.PG, 'image': 'sha256:' + '7' * 64}):
            return compose.ComposeAdapter(self.runtime, single, architecture='arm64')

    def test_runtime_subtree_has_distinct_original_and_managed_bind_without_pgdata_change(self):
        adapter = self.adapter()
        package = adapter.compose(1, self.runtime.IMAGE + '@' + base.SOURCE[2], 'a' * 32)
        target_mounts = package['services']['database']['volumes'][:]
        adapter.original_compose(self.runtime, package, self.runtime.WORK)
        original = self.runtime.WORK / 'original-postgres-runtime'
        self.assertTrue(original.is_dir())
        self.assertEqual(list(original.iterdir()), [])
        self.assertEqual(compose.PG_RUNTIME, '/run/postgresql')
        self.assertEqual(target_mounts, ['${APP_DATA_DIR}/postgres:' + compose.PG_PATH,
                                       '${APP_DATA_DIR}/postgres-runtime:/run/postgresql'])
        self.assertEqual(package['services']['database']['volumes'], ['pgdata:' + compose.PG_PATH,
                                                                    str(original) + ':/run/postgresql'])
        self.assertEqual(package['services']['database']['command'], ['postgres'])
        self.assertEqual(package['services']['database']['environment'], {'POSTGRES_DB': 'adoption', 'POSTGRES_HOST_AUTH_METHOD': 'trust'})
        self.assertNotIn('entrypoint', package['services']['database'])

    def test_runtime_ownership_must_match_postgres_and_stock_mode(self):
        adapter = self.adapter()
        valid = '70:70:700\n70:70:600\n70:70:3775'
        with patch.object(self.runtime, 'run', return_value=valid) as query:
            self.assertEqual(adapter.ownership(self.runtime, compose_base.DB), valid)
            self.assertEqual(query.call_args.args[0][-3:], [compose.PG_PATH, compose.PG_PATH + '/PG_VERSION', compose.PG_RUNTIME])
        for invalid in ('70:70:700\n70:70:600\n0:0:3775', '70:70:700\n70:70:600\n70:70:3777'):
            with patch.object(self.runtime, 'run', return_value=invalid):
                with self.assertRaisesRegex(base.Refused, 'postgres-runtime-ownership'):
                    adapter.ownership(self.runtime, compose_base.DB)

    def test_preseed_uses_verified_image_vendor_uid_and_gid_only_on_new_runtime_leaf(self):
        adapter = self.adapter()
        package = adapter.compose(1, self.runtime.IMAGE + '@' + base.SOURCE[2], 'a' * 32)
        def run(command, **kwargs):
            if command[1:3] == ['volume', 'ls']:
                return ''
            self.assertEqual(command[:4], ['docker', 'exec', 'runtipi-db', 'id'])
            return '71' if command[-2] == '-u' else '72'
        with patch.object(self.runtime, 'run', side_effect=run):
            adapter.original_compose(self.runtime, package, self.runtime.WORK)
        expected = self.runtime.WORK / 'original-postgres-runtime'
        self.assertTrue(expected.is_dir())
        self.assertEqual(list(expected.iterdir()), [])
        self.chown.assert_called_once_with(expected, 71, 72, follow_symlinks=False)
        self.assertEqual(expected.parent, self.runtime.WORK)

    def test_invalid_vendor_identity_never_creates_or_reowns_a_runtime_leaf(self):
        adapter = self.adapter()
        for invalid in ('0', '-1', 'not-numeric', str(2**32 - 1)):
            with self.subTest(identity=invalid):
                package = adapter.compose(1, self.runtime.IMAGE + '@' + base.SOURCE[2], 'a' * 32)
                def run(command, **kwargs):
                    return '' if command[1:3] == ['volume', 'ls'] else invalid
                with patch.object(self.runtime, 'run', side_effect=run):
                    with self.assertRaisesRegex(base.Refused, 'postgres-vendor-identity-refused'):
                        adapter.original_compose(self.runtime, package, self.runtime.WORK)
                self.assertFalse((self.runtime.WORK / 'original-postgres-runtime').exists())
                self.chown.assert_not_called()

    def test_runtime_group_mismatch_stays_a_failure_and_reports_only_fixed_booleans(self):
        adapter = self.adapter()
        with patch.object(self.runtime, 'run', return_value='70:70:700\n70:70:600\n70:0:3775'):
            with self.assertRaisesRegex(base.Refused, 'postgres-runtime-ownership') as caught:
                adapter.ownership(self.runtime, compose_base.DB)
        self.assertEqual(caught.exception.evidence, {'postgresRuntimeUidMatchesData': True,
            'postgresRuntimeGidMatchesData': False, 'postgresRuntimeModeMatchesStock': True})
        self.assertNotIn('70:', json.dumps(caught.exception.evidence))

    def test_layer_diagnostic_reports_fixed_owner_scope_counts_without_paths(self):
        adapter = self.adapter()
        adapter.original_db = compose_base.DB
        def diff(command, **kwargs):
            return 'A /ota-data' if command[-1] == base.ORIGINAL else (
                'C /run/postgresql\nA /run/postgresql/.s.PGSQL.5432\nC /synthetic-private-location')
        with patch.object(self.runtime, 'run', side_effect=diff):
            evidence = single.layer_readback(self.runtime, base.ORIGINAL, adapter)
        self.assertEqual(evidence, {
            'web': {'readback': 'available', 'counts': {'data-mountpoint:added': 1}},
            'database': {'readback': 'available', 'counts': {'postgres-runtime-directory:changed': 1,
                'postgres-runtime-child:added': 1, 'other-layer-path:changed': 1}},
        })
        rendered = json.dumps(evidence)
        self.assertNotIn('/', rendered)
        self.assertNotIn('synthetic-private-location', rendered)
        self.assertNotIn('.s.PGSQL', rendered)

    def test_layer_diagnostic_unavailable_or_oversized_does_not_mean_clean(self):
        for failure in (base.Refused('unavailable'), subprocess.TimeoutExpired(['docker', 'diff'], 10)):
            with patch.object(self.runtime, 'run', side_effect=failure):
                self.assertEqual(single.layer_readback(self.runtime, base.ORIGINAL), {'web': {'readback': 'unavailable'}})
        with patch.object(self.runtime, 'run', return_value='C /unknown\n' * 257):
            self.assertEqual(single.layer_readback(self.runtime, base.ORIGINAL), {'web': {'readback': 'too-many-changes'}})


if __name__ == '__main__':
    unittest.main()
