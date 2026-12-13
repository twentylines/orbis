import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import Mock, patch


from test_orbis_host_legacy_ownership import L as MODES


class StockModesTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.workspace = Path(temporary.name).resolve()
        self.root = self.workspace / 'shared-stock'
        self.root.mkdir(mode=0o755)
        self.control = self.workspace / 'authority'
        self.control.mkdir(mode=0o700)
        self.intent = self.control / 'permission-intent.json'
        for path, (kind, default, _, _) in MODES.STOCK_MODES.items():
            target = self.root / path
            if kind == 'file':
                target.write_bytes(b'synthetic retained data\n')
            else:
                target.mkdir()
            target.chmod(default)
        (self.root / 'unrelated').mkdir(mode=0o777)
        self.app = self.root / 'unrelated' / 'application'
        self.app.write_text('retained')
        self.app.chmod(0o666)
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        self.addCleanup(os.close, fd)
        self.mount_id = Mock(return_value=22)
        self.guard = Mock()
        self.data = MODES.StockData(fd, self.guard, self.mount_id)
        uid = patch.object(MODES, 'OWNER', os.geteuid())
        uid.start()
        self.addCleanup(uid.stop)

    def record(self, plan):
        with open(self.intent, 'xb') as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(json.dumps(plan, sort_keys=True).encode())
            stream.flush()
            os.fsync(stream.fileno())

    def verify(self, plan):
        if not self.intent.exists() or json.loads(self.intent.read_bytes()) != plan:
            raise MODES.StockPermissionError('Root intent was not recorded')

    def permissions(self):
        return {name: stat.S_IMODE((self.root / name).stat().st_mode) for name in MODES.STOCK_MODES}

    def test_preview_is_read_only_and_redacted(self):
        prior = self.permissions()
        plan = self.data.review()
        self.assertEqual(self.permissions(), prior)
        self.assertNotIn('synthetic retained data', json.dumps(plan))
        self.assertEqual(plan['entries']['state']['preparedMode'], 0o755)
        self.assertEqual(plan['entries']['.env']['preparedMode'], 0o600)
        self.assertEqual(stat.S_IMODE(self.app.stat().st_mode), 0o666)
        self.assertFalse(self.intent.exists())

    def test_interrupted_effect_resumes_and_restores_only_reviewed_modes(self):
        plan = self.data.review()
        original = self.permissions()
        self.record(plan)
        chmod = os.fchmod
        class Restart(Exception):
            pass
        calls = []

        def interrupted(fd, mode):
            self.assertTrue(self.intent.exists())
            calls.append(mode)
            chmod(fd, mode)
            if len(calls) == 1:
                raise Restart

        with patch.object(MODES.os, 'fchmod', side_effect=interrupted):
            with self.assertRaises(Restart):
                self.data.move(plan, prepare=True, verify_intent=self.verify)
        self.assertEqual(calls, [0o755])
        self.assertEqual(self.permissions()['state'], 0o755)
        self.assertEqual(self.permissions()['.env'], 0o664)
        self.data.move(plan, prepare=True, verify_intent=self.verify)
        self.assertEqual(self.permissions(), {name: item['preparedMode'] for name, item in plan['entries'].items()})
        with patch.object(MODES.os, 'fchmod', wraps=os.fchmod) as changed:
            self.data.move(plan, prepare=True, verify_intent=self.verify)
        changed.assert_not_called()
        self.data.move(plan, prepare=False, verify_intent=self.verify)
        self.assertEqual(self.permissions(), original)
        self.assertEqual(self.app.read_text(), 'retained')
        self.assertEqual(stat.S_IMODE(self.app.stat().st_mode), 0o666)

    def test_missing_root_intent_blocks_before_any_effect(self):
        prior = self.permissions()
        plan = self.data.review()
        with self.assertRaisesRegex(MODES.StockPermissionError, 'not recorded'):
            self.data.move(plan, prepare=True, verify_intent=self.verify)
        self.assertEqual(self.permissions(), prior)

    def test_altered_source_file_prevents_effect_despite_saved_intent(self):
        plan = self.data.review()
        self.record(plan)
        selected = self.root / '.env'
        selected.write_bytes(b'replaced bytes')
        before = self.permissions()
        with self.assertRaisesRegex(MODES.StockPermissionError, 'custody changed'):
            self.data.move(plan, prepare=True, verify_intent=self.verify)
        self.assertEqual(self.permissions(), before)

    def test_existing_symlink_or_different_mount_cannot_be_reviewed(self):
        selected = self.root / '.env'
        selected.unlink()
        selected.symlink_to(self.app)
        with self.assertRaises(OSError):
            self.data.review()
        selected.unlink()
        selected.write_bytes(b'fixture source')
        self.mount_id.side_effect = lambda fd: 22 if fd == self.data.root_fd else 33
        with self.assertRaisesRegex(MODES.StockPermissionError, 'separate custody'):
            self.data.review()

    def test_unsupported_mode_and_scope_extension_are_refused(self):
        target = self.root / 'docker-compose.yml'
        target.chmod(0o666)
        with self.assertRaisesRegex(MODES.StockPermissionError, 'unrecognized'):
            self.data.review()
        target.chmod(0o664)
        plan = self.data.review()
        plan['entries']['unrelated/application'] = None
        self.record(plan)
        with self.assertRaisesRegex(MODES.StockPermissionError, 'unexpected source'):
            self.data.move(plan, prepare=True, verify_intent=self.verify)
        self.assertEqual(stat.S_IMODE(self.app.stat().st_mode), 0o666)


class ReviewedStockModesTest(unittest.TestCase):
    def test_shared_plan_binds_existing_layout_and_exact_stock_controller(self):
        from test_orbis_fresh_namespace import FreshNamespaceTests, M
        adopted = FreshNamespaceTests('test_complete_and_restart_proof_use_only_exact_protected_namespace')
        adopted.setUp()
        self.addCleanup(adopted.doCleanups)
        case = adopted.c
        stock = 'ghcr.io/runtipi/runtipi:v4.12.0'
        (case.root / 'VERSION').write_text('v4.12.0\n')
        target = {**case.f.manifest, 'runtipiCompatibility': '4.12.0'}
        case.f.raw['Config']['Image'] = stock
        case.host.PLAN.plan.return_value = {'configuredImage': stock}
        # Real stock creates these children as Root even when the enclosing
        # installation directory belongs to its user.
        for name in ('state', 'cache', 'user-config'):
            info = (case.root / name).stat()
            case.observed_data_owners.discard((info.st_dev, info.st_ino))
        for name in ('state', 'user-config'):
            (case.root / name).chmod(0o777)
        with patch.object(M.L, 'OWNER', os.geteuid()), case.b.guarded():
            plan = M.L.review(case.host, case.root, case.reader, target)
            self.assertEqual(plan['root'], str(case.root))
            self.assertEqual(plan['dataAncestry'][-1]['uid'], 1000)
            self.assertEqual(plan['controller']['id'], case.f.raw['Id'])
            self.assertEqual(plan['custody']['receipt']['path'], str(case.namespace / 'layout.json'))
            self.assertEqual(plan['target']['manifestSha256'], M.L.K.digest(target))
            self.assertEqual(plan['stockPermissionPlan']['entries']['state']['mode'], 0o777)
            self.assertEqual((case.root / 'state').stat().st_mode & 0o777, 0o777)
            (case.root / 'VERSION').write_text('v4.13.0\n')
            with self.assertRaises(ValueError):
                M.L.review(case.host, case.root, case.reader, target)


if __name__ == '__main__':
    unittest.main()
