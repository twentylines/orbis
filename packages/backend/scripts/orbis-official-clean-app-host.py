"""Move from a fixture source to an independently installed backup target on one hosted runner."""

import json
import os
from pathlib import Path
import re
import stat


SYSTEMCTL = '/usr/bin/systemctl'
UNITS = Path('/etc/systemd/system')
CORE_CONTAINERS = ('runtipi-reverse-proxy', 'runtipi', 'runtipi-queue', 'runtipi-db')
CORE_NETWORKS = {'runtipi_tipi_main_network', 'runtipi_tipi_core_network'}
HOST_PATHS = tuple(Path(name) for name in (
    '/etc/orbis', '/etc/orbis-sentinel', '/opt/orbis', '/opt/orbis-sentinel',
    '/run/orbis', '/run/orbis-sentinel', '/run/orbis-sentinel-tailscale',
    '/run/orbis-sentinel-update-progress', '/var/lib/orbis', '/var/lib/orbis-sentinel',
))


def unit_files():
    return sorted(UNITS.glob('orbis-*'))


def assert_clean_source_runner(runtime, environment):
    runtime.require(environment.get('GITHUB_ACTIONS') == 'true' and environment.get('RUNNER_ENVIRONMENT') == 'github-hosted'
                    and environment.get('GITHUB_REPOSITORY') == runtime.REPO
                    and environment.get('GITHUB_REF') == 'refs/heads/main'
                    and environment.get('DRAFT_VERIFY_APP_RESTORE') == 'true'
                    and os.getuid() == os.geteuid() == 0 and runtime.ROOT == runtime.WORK / 'server',
                    'clean-app-host-scope-refused')
    runtime.require(not any(os.path.lexists(path) for path in HOST_PATHS) and not unit_files(),
                    'clean-app-host-native-state-already-exists')
    runtime.require(not runtime.run(runtime.DOCKER + ['ps', '-aq']), 'clean-app-host-workloads-already-exist')


def owned_docker(runtime, app_ids):
    names = runtime.run(runtime.DOCKER + ['ps', '-a', '--format', '{{.Names}}']).splitlines()
    runtime.require(len(names) == len(CORE_CONTAINERS) + len(app_ids) and set(CORE_CONTAINERS) <= set(names),
                    'clean-app-host-unexpected-container-set')
    core = runtime.run(runtime.DOCKER + ['inspect', '--format', '{{.Id}}', *CORE_CONTAINERS]).splitlines()
    all_ids = runtime.run(runtime.DOCKER + ['ps', '-aq', '--no-trunc']).splitlines()
    runtime.require(set(core + list(app_ids)) == set(all_ids) and len(all_ids) == len(names),
                    'clean-app-host-unowned-container')
    data_mounts = (('runtipi', '/data/state', 'state'), ('runtipi-db', '/var/lib/postgresql/data', 'data/postgres'))
    for name, expected_destination, relative_path in data_mounts:
        mounts = json.loads(runtime.run(runtime.DOCKER + ['inspect', '--format', '{{json .Mounts}}', name]))
        selected = [mount for mount in mounts if mount['Destination'] == expected_destination]
        runtime.require(len(selected) == 1 and selected[0]['Type'] == 'bind'
                        and selected[0]['Source'] == str(runtime.ROOT / relative_path),
                        'clean-app-host-platform-data-custody-refused')
    networks = runtime.run(runtime.DOCKER + ['network', 'ls', '--filter', 'label=com.docker.compose.project=runtipi',
                                             '--format', '{{.Name}}']).splitlines()
    runtime.require(set(networks) == CORE_NETWORKS and len(networks) == len(CORE_NETWORKS),
                    'clean-app-host-unexpected-controller-networks')
    return core


def parking_plan(runtime, source_custody, units):
    paths = [*HOST_PATHS, *units]
    plan = {}
    for path in paths:
        if not os.path.lexists(path):
            continue
        info = path.lstat()
        on_runner_tmpfs = path.parent == Path('/run')
        destination = (Path('/run') / ('.orbis-restore-source-' + path.name) if on_runner_tmpfs
                       else source_custody / path.relative_to('/'))
        destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        runtime.require(info.st_uid == 0 and (path in units or stat.S_ISDIR(info.st_mode))
                        and not os.path.lexists(destination)
                        and path.parent.stat().st_dev == destination.parent.stat().st_dev,
                        'clean-app-host-state-custody-refused')
        plan[path] = destination
    return plan


def retire_source(runtime, app_ids):
    """Detach only the verified disposable source, preserving its persistent files."""
    core = owned_docker(runtime, app_ids)
    units = unit_files()
    allowed = r'orbis-(?:host|sentinel)(?:[-a-z]*)(?:@)?\.(?:service|socket|timer)(?:\.d)?'
    runtime.require(UNITS / 'orbis-host.service' in units and UNITS / 'orbis-sentinel.socket' in units
                    and all(re.fullmatch(allowed, path.name) for path in units), 'clean-app-host-source-units-refused')
    services = [path.name for path in units if path.suffix == '.service' and '@' not in path.name]
    listeners = [path.name for path in units if path.suffix in {'.socket', '.timer'}]
    source_custody = runtime.WORK / 'restore-source-native-state'
    source_custody.mkdir(mode=0o700)
    plan = parking_plan(runtime, source_custody, units)

    runtime.run([SYSTEMCTL, 'stop', *listeners, *services], timeout=60, code='clean-app-host-source-services-stop-refused')
    runtime.run([SYSTEMCTL, 'disable', *listeners, *services], timeout=45, code='clean-app-host-source-services-disable-refused')
    runtime.run(runtime.DOCKER + ['stop', '--time', '20', *app_ids, *core[:2]], timeout=50,
                code='clean-app-host-source-apps-stop-refused')
    runtime.run(runtime.DOCKER + ['stop', '--time', '30', *core[2:]], timeout=50,
                code='clean-app-host-source-data-stop-refused')
    runtime.run(runtime.DOCKER + ['rm', *app_ids, *core], timeout=45, code='clean-app-host-source-detach-refused')
    runtime.run(runtime.DOCKER + ['network', 'rm', *sorted(CORE_NETWORKS)], timeout=30,
                code='clean-app-host-source-network-detach-refused')
    for original, destination in plan.items():
        if os.path.lexists(original):
            original.rename(destination)
    runtime.run([SYSTEMCTL, 'daemon-reload'], timeout=45, code='clean-app-host-systemd-reload-refused')
    runtime.require(not any(os.path.lexists(path) for path in HOST_PATHS) and not unit_files()
                    and not runtime.run(runtime.DOCKER + ['ps', '-aq']),
                    'clean-app-host-source-state-still-active')


def verify_separate_installation(runtime, app_backup, source_root):
    urn = app_backup.urn.split(':', 1)[0]
    source_marker = source_root / 'app-data' / '_user' / urn / 'web' / 'marker'
    runtime.require(runtime.ROOT == runtime.WORK / 'restore-target'
                    and runtime.ROOT != source_root and source_marker.is_file()
                    and source_marker.read_text() == app_backup.marker,
                    'clean-app-host-source-file-not-preserved')
