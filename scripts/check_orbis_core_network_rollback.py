"""Interrupt one genuine Docker network connection in the disposable CI fixture."""

import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import uuid


DOCKER = ('docker', '--context', 'default')
PEERS = ('runtipi-db', 'runtipi-queue')
CONTROLLER = 'runtipi'
PROXY = 'runtipi-reverse-proxy'
INTERRUPTED = 86
LABEL = 'io.orbis.test.core-rollback'


def require(value, detail):
    if not value:
        raise RuntimeError(detail)


def docker(*arguments):
    return subprocess.check_output([*DOCKER, *arguments], text=True, timeout=30).strip()


def load_controller():
    script = Path(__file__).with_name('orbis-host-controller-update.py')
    spec = importlib.util.spec_from_file_location('controller_update_native_test', script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def exercise(module, directory, nonce):
    host = module.D.load('orbis-host.py', 'controller_update_native_test_host')
    runtime = module.D.DockerRestoreRuntime(SimpleNamespace(
        host=host, authority=host.AUTHORITY, root=directory, context='default',
    ))
    require(runtime.reader.socket() in {'/var/run/docker.sock', '/run/docker.sock'}, 'Docker must use the local runner socket')
    require(docker('info', '--format', '{{.OSType}}') == 'linux', 'A Linux Docker daemon is required')
    app = 'orbis-network-check-' + nonce[:16]
    names = (CONTROLLER, PROXY, *PEERS, app)
    require(not set(names) & set(docker('container', 'ls', '--all', '--format', '{{.Names}}').splitlines()),
            'The fixture container names must be unused')
    existing_networks = docker('network', 'ls', '--format', '{{.Name}}').splitlines()
    require(module.CORE_NETWORK not in existing_networks, 'The private bridge already exists')
    image = docker('image', 'inspect', '--format', '{{.Id}}', 'postgres:14')
    require(re.fullmatch(r'sha256:[a-f0-9]{64}', image), 'The CI service image must already be available')
    source_network = 'orbis-network-source-' + nonce[:16]
    owned = {}
    source_id = None

    def endpoint(container):
        return container['NetworkSettings']['Networks']

    def disposable(resource, identifier, name, value):
        argv = ['--format', f'{{{{index {value} "{name}"}}}}', identifier]
        return docker(resource, 'inspect', *argv)

    try:
        source_id = docker('network', 'create', '--label', f'{LABEL}={nonce}', source_network)
        for name in names:
            identifier = docker('container', 'create', '--name', name, '--network', source_network,
                                '--network-alias', name, '--label', f'{LABEL}={nonce}', '--entrypoint', '/bin/sh',
                                image, '-c', 'exec sleep 300')
            require(re.fullmatch(r'[a-f0-9]{64}', identifier), 'Docker returned an invalid container identity')
            owned[name] = identifier
        docker('container', 'start', *owned.values())
        before = {name: runtime.inspect(identifier) for name, identifier in owned.items()}
        require(all(set(endpoint(row)) == {source_network} and endpoint(row)[source_network]['NetworkID'] == source_id
                    for row in before.values()), 'The original topology must use the reviewed source bridge')
        peers = {name: before[name] for name in PEERS}
        record = {
            'source': before[CONTROLLER], 'proxy': before[PROXY], 'peers': peers, 'nonce': nonce,
            'peerDefinitions': {name: runtime.definition(row) for name, row in peers.items()},
            'body': {'NetworkingConfig': {'EndpointsConfig': {source_network: {}}}},
            'sourceBootstrapProfile': {'profile': module.BOOTSTRAP.LEGACY},
        }
        journal = directory / 'journal.json'

        def save(value):
            pending = journal.with_suffix('.pending')
            with pending.open('wb') as stream:
                stream.write(runtime.P.canonical(value))
                stream.flush()
                os.fsync(stream.fileno())
            pending.replace(journal)

        fixture = SimpleNamespace(root=directory, P=runtime.P, runtime=runtime, save=save,
                                  optional_container=runtime.inspect)
        network = module.CoreNetwork(fixture)

        def preserved(value):
            network.verify(value)
            for name in (PROXY, app):
                original, current = before[name], runtime.inspect(owned[name])
                require(runtime.definition(current) == runtime.definition(original) and current['State']['Running']
                        and original['State']['StartedAt'] == current['State']['StartedAt'],
                        'A live fixture peer changed during management-network rollback')

        fixture.preserved = preserved
        network.prepare(record)
        docker('container', 'stop', *[owned[name] for name in (CONTROLLER, *PEERS)])
        target = record['coreNetwork']['id']
        engine = runtime.engine
        process = os.fork()
        if process == 0:
            def interrupt(method, route, body=None, **options):
                result = engine(method, route, body, **options)
                if method == 'POST' and route == f'/networks/{target}/connect':
                    os._exit(INTERRUPTED)
                return result
            runtime.engine = interrupt
            try:
                network.move(record, 'target')
            except Exception as error:
                os.write(2, ('Network transition failed before its interruption: ' + str(error) + '\n').encode())
            os._exit(1)
        _, status = os.waitpid(process, 0)
        require(os.waitstatus_to_exitcode(status) == INTERRUPTED, 'The interruption did not follow a Docker connection')
        interrupted = json.loads(journal.read_bytes())
        active = interrupted['coreNetwork']['active']
        require(active is not None and active['method'] == 'connect' and active['peer'] == PEERS[0],
                'The first connection intent must survive the interruption')
        require(set(endpoint(runtime.inspect(owned[PEERS[0]]))) == {source_network, module.CORE_NETWORK}
                and set(endpoint(runtime.inspect(owned[PEERS[1]]))) == {source_network},
                'Docker must have applied exactly one endpoint transition')
        network.move(interrupted, 'source')
        network.retire_for_legacy_rollback(interrupted)
        settled = json.loads(journal.read_bytes())['coreNetwork']
        require(settled['active'] is None and settled['goal'] == 'source' and settled['retirement'] == 'complete'
                and network.network(target, optional=True) is None, 'The journal and retired bridge must agree')
        docker('container', 'start', *[owned[name] for name in (CONTROLLER, *PEERS)])
        preserved(interrupted)
        for name in (CONTROLLER, *PEERS):
            current = runtime.inspect(owned[name])
            require(current['Id'] == before[name]['Id'] and current['State']['Running']
                    and current['HostConfig']['RestartPolicy'] == before[name]['HostConfig']['RestartPolicy']
                    and set(endpoint(current)) == {source_network}
                    and endpoint(current)[source_network]['NetworkID'] == source_id
                    and set(endpoint(current)[source_network].get('Aliases') or [])
                    == set(endpoint(before[name])[source_network].get('Aliases') or []),
                    'A recovered source endpoint or identity changed')
        print('Native network rollback restored the original endpoints and kept the live proxy and app running.')
    finally:
        for identifier in reversed(list(owned.values())):
            if disposable('container', identifier, LABEL, '.Config.Labels') == nonce:
                docker('container', 'rm', '--force', '--volumes', identifier)
        if source_id is not None and disposable('network', source_id, LABEL, '.Labels') == nonce:
            docker('network', 'rm', source_id)
        if module.CORE_NETWORK in docker('network', 'ls', '--format', '{{.Name}}').splitlines():
            if disposable('network', module.CORE_NETWORK, 'io.orbis.controller-update', '.Labels') == nonce:
                docker('network', 'rm', module.CORE_NETWORK)


if __name__ == '__main__':
    require(sys.platform == 'linux' and os.environ.get('GITHUB_ACTIONS') == 'true'
            and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted', 'Run only on a disposable GitHub-hosted Linux runner')
    with tempfile.TemporaryDirectory(prefix='orbis-network-rollback-', dir=os.environ['RUNNER_TEMP']) as fixture:
        exercise(load_controller(), Path(fixture), uuid.uuid4().hex)
