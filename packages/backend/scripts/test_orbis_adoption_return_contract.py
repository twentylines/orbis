"""Regular Stop may remove managed IDs. Native effects remain mocked."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import test_orbis_official_docker_adoption as base
import test_orbis_official_docker_adoption_compose as compose_base

subject = base.subject


class StopModel(base.Runtime):
    def __init__(self, root):
        super().__init__(root)
        self.removed = set()
        self.project_running = self.inventory_unavailable = self.start_failure = False

    def http(self, method, route, **kwargs):
        response = super().http(method, route, **kwargs)
        if route.endswith('/stop'):
            self.removed.add('f' * 64)
        return response

    def run(self, command, **kwargs):
        if command[1:3] == ['ps', '-q']:
            self.calls.append(('command', command))
            if self.inventory_unavailable:
                raise base.Refused(kwargs['code'])
            return 'f' * 64 if self.project_running and 'label=com.docker.compose.project=' in command[-1] else ''
        if self.start_failure and command[:2] == ['docker', 'start']:
            self.calls.append(('command', command))
            raise base.Refused(kwargs['code'])
        return super().run(command, **kwargs)


class ReturnContracts(unittest.TestCase):
    def setUp(self):
        temp = Path(__file__).parent / '.test-tmp'
        temp.mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=temp)
        self.addCleanup(self.temporary.cleanup)
        self.runtime = StopModel(Path(self.temporary.name))
        self.helper = base.Helper()

    def run_fixture(self):
        def inspect(runtime, identifier):
            if identifier in runtime.removed:
                raise base.Refused('native-command-refused')
            return {'reference': runtime.IMAGE + '@' + base.TARGET[2], 'mounts': [], 'state': {'Running': False}}
        with patch.object(subject.sys, 'platform', 'linux'), patch.object(subject.os, 'geteuid', return_value=0), \
             patch.object(self.helper, 'catalogue_fixture', base.fake_catalogue, create=True), \
             patch.object(subject, 'inspect', side_effect=inspect), \
             patch.object(subject, 'source_readback', return_value={'state': {'ExitCode': 0}}), \
             patch.object(subject, 'discover', return_value=base.SOURCE_ID), patch.object(subject, 'target_only'):
            return subject.run(self.runtime, self.helper, 'private-session', base.SOURCE, base.TARGET, base.ENV)

    def test_regular_stop_removes_old_ids_and_return_still_verifies(self):
        self.assertTrue(self.run_fixture()['passed'])
        self.assertEqual(self.runtime.removed, {'f' * 64})
        commands = [row[1] for row in self.runtime.calls if row[0] == 'command']
        source_start = commands.index(['docker', 'start', base.ORIGINAL])
        inventories = [(index, row[-1]) for index, row in enumerate(commands) if row[1:3] == ['ps', '-q']]
        self.assertEqual([row[1] for row in inventories], ['label=runtipi.appurn=' + subject.URN,
            'label=com.docker.compose.project=' + subject.URN.replace(':', '_')])
        self.assertTrue(all(index < source_start for index, _ in inventories))

    def test_project_scoped_live_container_prevents_original_start(self):
        self.runtime.project_running = True
        with self.assertRaisesRegex(base.Refused, 'managed-still-running-on-return') as caught:
            self.run_fixture()
        self.assertEqual(caught.exception.evidence['dockerAdoptionReturnStep'], 'verify-managed-stopped')
        self.assertFalse(any(row[0] == 'command' and row[1][:2] == ['docker', 'start'] for row in self.runtime.calls))
        receipt = json.loads((self.runtime.WORK / 'docker-adoption-single/receipt.private.json').read_text())
        self.assertFalse(receipt['passed'])

    def test_unavailable_inventory_is_not_empty_inventory(self):
        self.runtime.inventory_unavailable = True
        with self.assertRaisesRegex(base.Refused, 'managed-stop-inventory-refused') as caught:
            self.run_fixture()
        self.assertEqual(caught.exception.evidence['dockerAdoptionReturnStep'], 'verify-managed-stopped')
        self.assertFalse(any(row[0] == 'command' and row[1][:2] == ['docker', 'start'] for row in self.runtime.calls))

    def test_original_start_failure_has_fixed_stage_without_masking(self):
        self.runtime.start_failure = True
        with self.assertRaisesRegex(base.Refused, 'original-return-start-refused') as caught:
            self.run_fixture()
        self.assertEqual(caught.exception.evidence['dockerAdoptionReturnStep'], 'start-original')
        self.assertEqual(caught.exception.evidence['dockerAdoptionPhase'], 'manual-original-return')

    def test_compose_uses_shared_all_service_inventory_without_stale_db_inspect(self):
        adapter = compose_base.subject.ComposeAdapter.__new__(compose_base.subject.ComposeAdapter)
        adapter.single = subject
        adapter.managed_db = 'f' * 64
        with patch.object(subject, 'managed_stopped') as stopped, patch.object(subject, 'inspect') as inspect:
            adapter.managed_stopped(self.runtime)
            stopped.assert_called_once_with(self.runtime)
            inspect.assert_not_called()


if __name__ == '__main__':
    unittest.main()
