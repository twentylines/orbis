"""Package/network and bounded refusal contracts. No Docker/network calls."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import test_orbis_official_docker_adoption as baseline
import test_orbis_official_docker_adoption_compose as compose_baseline

spec = importlib.util.spec_from_file_location('review_runtime', Path(__file__).with_name('orbis-official-upgrade-runtime.py'))
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)
single = baseline.subject
compose = compose_baseline.subject


class ReviewContracts(unittest.TestCase):
    def test_controller_handoff_requires_real_peer_restarts_and_an_uninterrupted_proxy(self):
        def original(name):
            return {'Id': name, 'State': {'Running': True, 'StartedAt': 'before'}}
        peers = ('runtipi-db', 'runtipi-queue')
        proxy = 'runtipi-reverse-proxy'
        record = {'source': original('old'), 'candidateId': 'runtipi', 'phase': 'committed',
                  'unbackedWritesPossible': True, 'noBackupHandoffSha256': 'a' * 64,
                  'peers': {name: original(name) for name in peers}, 'proxy': original(proxy)}
        live = {name: {'id': name, 'running': True, 'started': 'before' if name == proxy else 'after'}
                for name in (*peers, proxy, 'runtipi')}
        runtime.verify_controller_handoff(record, live)
        for name, change in [('runtipi', {'id': 'old'}), (peers[0], {'started': 'before'}),
                             (peers[1], {'running': False}), (proxy, {'started': 'after'})]:
            with self.subTest(name=name), self.assertRaises(runtime.Refused):
                runtime.verify_controller_handoff(record, {**live, name: {**live[name], **change}})
        with self.assertRaises(runtime.Refused):
            runtime.verify_controller_handoff({**record, 'noBackupHandoffSha256': None}, live)

    def test_both_exact_package_writers_use_only_the_catalogue_private_network(self):
        temp = Path(__file__).parent / '.test-tmp'
        temp.mkdir(exist_ok=True)
        adapter = compose.ComposeAdapter.__new__(compose.ComposeAdapter)
        adapter.single, adapter.postgres = single, compose_baseline.PG
        with tempfile.TemporaryDirectory(dir=temp) as location:
            for writer in (single.package, adapter.package):
                for version, pin in ((1, baseline.SOURCE), (2, baseline.TARGET)):
                    directory = Path(location) / ('single' if writer == single.package else 'compose') / str(version)
                    writer(baseline.Helper(), directory, single.APP, version, baseline.Runtime.IMAGE + '@' + pin[2], 'a' * 32)
                    body = json.loads((directory / 'apps' / single.APP / 'docker-compose.yml').read_text())
                    self.assertEqual(set(body['networks']), {single.PRIVATE_NETWORK})
                    self.assertEqual(body['networks'][single.PRIVATE_NETWORK], {'driver': 'bridge', 'internal': True})
                    self.assertTrue(all(service['networks'] == [single.PRIVATE_NETWORK] for service in body['services'].values()))
                    self.assertNotIn('default', body['networks'])
        project = single.URN.replace(':', '_')
        self.assertEqual(single.PRIVATE_NETWORK, project + '_network')
        target_name = project + '_' + single.PRIVATE_NETWORK
        self.assertIn(target_name, {project + '_network', project + '_' + project + '_network'})
        self.assertNotEqual('orbis-adoption-original_' + single.PRIVATE_NETWORK, target_name)

    def test_known_review_refusal_maps_to_fixed_class(self):
        message = 'The prepared app uses a network outside its catalogue deployment.'
        self.assertEqual(runtime.docker_adoption_refusal(json.dumps({'message': message}).encode()), 'target-network-scope')
        self.assertEqual(runtime.docker_adoption_refusal(json.dumps({'message': 'Runtime settings differ. Match the environment, published ports, health check and resource limits before adoption.'}).encode()), 'runtime-settings')

    def test_unrecognized_malformed_or_oversized_response_never_escapes(self):
        for body in (b'not-json', b'\xff', b'{}', b'[]', b'{"message":["unknown"]}',
                     b'{"message":"synthetic-sensitive-value"}', b'x' * 4097):
            with self.subTest(size=len(body)):
                self.assertEqual(runtime.docker_adoption_refusal(body), 'unclassified')

    def test_http_refusal_preserves_status_and_only_normalized_reason(self):
        class Reply:
            status = 409
            def read(self, maximum):
                return b'{"message":"The prepared app uses a network outside its catalogue deployment.","private":"never-emit"}'
        class Connection:
            def __init__(self, *args, **kwargs): pass
            def request(self, *args, **kwargs): pass
            def getresponse(self): return Reply()
            def close(self): pass
        with patch.object(runtime, 'HTTPConnection', Connection):
            with self.assertRaises(runtime.Refused) as caught:
                runtime.http('POST', '/api/docker-apps/' + 'a' * 64 + '/adoption/review')
        self.assertEqual(str(caught.exception), 'loopback-api-refused')
        self.assertEqual(caught.exception.evidence, {'loopbackRoute': 'docker-adoption-review',
            'loopbackStatus': 409, 'dockerAdoptionRefusal': 'target-network-scope'})


if __name__ == '__main__':
    unittest.main()
