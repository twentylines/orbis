#!/usr/bin/python3 -IB
# Orbis managed host command
"""Local Linux operator commands. Normalization retires only the verified legacy broker."""
import copy
import fcntl
import hashlib
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import runpy
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager, nullcontext

COMMAND = Path('/usr/local/bin/orbis')
STATE = Path('/var/lib/orbis-cli')
STATE_OWNER = 0
POLICY = Path('/var/lib/orbis/state/sentinel-shutdown.json')
HOST = 'orbis-host.service'
UNITS = {HOST, 'orbis-sentinel.service', 'orbis-sentinel.socket', 'orbis-local-ota.service',
         *(f'orbis-lan@{port}.{kind}' for kind in ('service', 'socket') for port in (80, 443))}
CORE, DB, QUEUE, PROXY = 'runtipi', 'runtipi-db', 'runtipi-queue', 'runtipi-reverse-proxy'
HOST_STATE = '.orbis-host-state.json'
REQUIRED_SERVICES = (DB, CORE, PROXY)
SERVICES = (DB, QUEUE, CORE, PROXY)
APP_HELP = """  orbis apps                  List installed apps and IDs
  orbis app start ID
  orbis app stop ID
  orbis app restart ID
  orbis app backup ID
  orbis app update ID         Back up and update an app
  orbis app update ID --no-backup
  orbis app update all        Queue eligible app updates

Use app-id:store-id for ID. Run orbis apps to find it."""
HELP = f"""Orbis   /   Local operator

  orbis                       Start or resume Orbis
  orbis suspend               Pause the dashboard and leave apps online
  orbis shutdown              Stop Orbis and apps except those kept on in Sentinel
  orbis restart               Restart the dashboard
  orbis status                Show services and dashboard health
  orbis doctor                Check the local installation
  orbis normalize --check     Inspect the legacy message queue
  orbis normalize --apply     Retire the idle queue with the dashboard stopped
  orbis recovery              Check or recover an interrupted update
  orbis recovery enroll       Set up browser recovery on a prepared host
  orbis url | version         Show the dashboard address or release
  orbis update --check        Check for an Orbis update
  orbis update                Review and confirm an Orbis update
  orbis logs [core|proxy|db|queue|host|sentinel] [-f]

  orbis reset-password        Reset the operator password interactively

{APP_HELP}
Shortcuts: orbis backup ID, orbis update ID, orbis update all.

Shutdown leaves Linux and Docker running. It does not disable boot services."""


def run(*args, **options):
    return subprocess.check_output(args, text=True, timeout=options.pop('timeout', 45), **options).strip()


def docker(*args, **options):
    return run('docker', '--context', options.pop('context_name', None) or context, *args, **options)


def setting(path, key, default=None):
    with path.open() as source:
        for line in source:
            if line.startswith(key + '='):
                value = shlex.split(line.split('=', 1)[1])
                if len(value) == 1:
                    return value[0]
    return default


def address():
    ip = ipaddress.ip_address(setting(root / '.env', 'INTERNAL_IP', '127.0.0.1'))
    port = int(setting(root / '.env', 'NGINX_PORT', 80))
    host = f'[{ip}]' if ip.version == 6 else str(ip)
    return 'http://' + host + (f':{port}' if port != 80 else '')


def interactive():
    return sys.stdout.isatty() and os.getenv('TERM') != 'dumb'


def ready():
    url = address()
    if interactive():
        # OSC 8 is a link, never a request to launch a remote application.
        print(f'  \033]8;;{url}\033\\Orbis is ready  {url}\033]8;;\033\\')
    else:
        print('Orbis is ready  ' + url)


def local_start():
    # Remain the desktop user. Only the service operation needs privileges.
    result = subprocess.call(['/usr/bin/sudo', '--', str(COMMAND)])
    if result:
        return result
    try:
        if input('  Press Enter to open Orbis, or q to exit  ').strip() == '':
            url = run('/usr/bin/sudo', '-n', '--', str(COMMAND), 'url', stderr=subprocess.DEVNULL)
            subprocess.run(['/usr/bin/xdg-open', url], check=True)
    except (KeyboardInterrupt, EOFError):
        print()
    except (OSError, subprocess.SubprocessError):
        print('  Open the link above in your browser.')
    return 0


def startup_frame(tick, label, colour):
    # Each Braille cell is a 2 × 4 dot grid. Sample the three logo arms at
    # dot resolution so their motion doesn't jump a whole character at a time.
    dots = [[0] * 14 for _ in range(7)]
    for arm in range(3):
        angle = math.tau * (arm / 3 + tick / 300)
        for i in range(112):
            t = i / 111
            radius = 3 + 9.75 * t
            a = angle - t * 3.25
            dx, dy = math.cos(a), math.sin(a)
            for r in (radius - .42, radius + .42):
                x = round(13.5 + r * dx)
                y = round(13.5 + r * dy)
                dots[y // 4][x // 2] |= ((1, 2, 4, 64), (8, 16, 32, 128))[x % 2][y % 4]
    dots[3][6] |= 48
    dots[3][7] |= 6

    def style(value, code):
        return f'\033[{code}m{value}\033[0m' if colour else value

    rows = []
    for y, row in enumerate(dots):
        stars = [' '] * 28
        for j, (column, height) in enumerate(((2, 3), (5, 1), (4, 5), (22, 0), (25, 2), (23, 5))):
            if y == height:
                stars[column] = '···∙✦∙··  '[(tick // 8 + j * 3) % 10]
        mark = ''.join(chr(0x2800 + cell) if cell else ' ' for cell in row)
        line = style(''.join(stars[:7]), '2') + style(mark, '36') + style(''.join(stars[21:]), '2')
        if y == 2:
            line += style('Orbis', '1')
        if y == 3:
            line += label
        rows.append(line)
    return rows


@contextmanager
def startup_display():
    def fits():
        size = shutil.get_terminal_size()
        return size.columns >= 60 and size.lines >= 9

    if not interactive() or sys.stdout.encoding.lower() != 'utf-8' or not fits():
        yield lambda label: print(label, flush=True)
        return

    # Reserve the space once. Every phase updates the same scene. Never hide
    # the cursor or change terminal modes, even if startup is interrupted.
    colour = not os.getenv('NO_COLOR')
    done = threading.Event()
    started = time.monotonic()
    label = 'Starting Orbis services'
    plain = False

    def stage(text):
        nonlocal label
        label = text
        if plain:
            print(text, flush=True)

    def draw():
        nonlocal plain
        while not done.is_set():
            if not fits():
                # Reflow can move the prompt. Never clear previous shell output.
                plain = True
                print('\n' + label, flush=True)
                return
            tick = int((time.monotonic() - started) * 24)
            rows = startup_frame(tick, label, colour)
            print('\r\033[6A' + '\r\n'.join(row + '\033[K' for row in rows), end='', flush=True)
            done.wait(1 / 24)

    print('\n' * 6, end='', flush=True)
    worker = threading.Thread(target=draw, daemon=True)
    worker.start()
    try:
        yield stage
    finally:
        done.set()
        worker.join()
        if not plain:
            clear = '\r' + '\033[2K\033[A' * 6 + '\033[2K' if fits() else '\n'
            print(clear, end='', flush=True)


@contextmanager
def phase(label):
    done = threading.Event()

    def spin():
        frames = ('⠋⠁', '⠙⠂', '⠹⠄', '⠸⡀', '⠴⠄', '⠦⠂', '⠧⠁', '⠏⠈')
        i = 0
        while not done.is_set():
            frame = frames[i % len(frames)]
            print(f'\r  {frame}  {label}', end='', flush=True)
            i += 1
            done.wait(.08)

    animated = interactive() and sys.stdout.encoding.lower() == 'utf-8'
    if animated:
        worker = threading.Thread(target=spin, daemon=True)
        worker.start()
    else:
        print(label, flush=True)
    try:
        yield
    finally:
        if animated:
            done.set()
            worker.join()
            print('\r\033[2K', end='', flush=True)
    if animated:
        print(f'  ✓   {label}')


def host_info(route='status'):
    return json.loads(run('curl', '-fsS', '--max-time', '15', '--unix-socket',
                          '/run/orbis/host.sock', 'http://localhost/v1/' + route))


def require_idle():
    for route in ('status', 'packages/job', 'restart'):
        info = host_info(route)
        if route == 'status' and info.get('serviceRole') == 'credentials-only':
            if info.get('job') is None:
                return
            raise RuntimeError('Resolve the previous Host operation before stopping.')
        job = info.get('job')
        if job and job.get('state') not in ('complete', 'failed', 'rolled-back', 'cancelled'):
            raise RuntimeError('An Orbis operation still needs attention. Check Updates before stopping.')
    if host_info('core-operation/maintenance').get('state') != 'idle':
        raise RuntimeError('Orbis is in maintenance. Wait for it to finish.')


def active_units():
    units = run('systemctl', 'list-units', '--state=active,activating', '--plain', '--no-legend',
                '--no-pager', 'orbis-*')
    return sorted(UNITS.intersection(line.split()[0] for line in units.splitlines() if line.strip()))


def inventory(*, shutdown=False):
    template = ('{{.Names}}\t{{.ID}}\t{{.State}}\t{{.Label "com.docker.compose.service"}}'
                '\t{{.Label "com.docker.compose.project.working_dir"}}')
    result = {}
    for row in docker('ps', '-a', '--no-trunc', '--filter', 'label=com.docker.compose.project=runtipi',
                      '--format', template).splitlines():
        name, identity, state, service, directory = row.split('\t')
        if name == service and name in SERVICES and Path(directory) == root:
            result[name] = (identity, state)
    valid = {frozenset(REQUIRED_SERVICES), frozenset(SERVICES)}
    if shutdown:
        valid |= {frozenset((DB, PROXY)), frozenset((DB, QUEUE, PROXY))}
    if frozenset(result) not in valid:
        raise RuntimeError('The Orbis Compose stack is incomplete or belongs to another directory.')
    return result


def app_groups(rows):
    # Group whole Compose projects, including database and helper containers.
    groups = {}
    for row in rows.splitlines():
        fields = row.split()
        if (len(fields) == 4 and re.fullmatch('[a-f0-9]{64}', fields[0])
                and ':' in fields[1] and fields[1].replace(':', '_') == fields[2]):
            groups.setdefault(fields[1], []).append((fields[0], fields[3]))
    return groups


def app_inventory(context_name):
    template = '{{.ID}} {{.Label "runtipi.appurn"}} {{.Label "com.docker.compose.project"}} {{.State}}'
    return app_groups(docker('ps', '-a', '--no-trunc', '--filter', 'label=runtipi.managed=true',
                             '--filter', 'label=runtipi.appurn', '--format', template, context_name=context_name))


def shutdown_policy(path):
    if path.is_symlink():
        raise ValueError('Invalid Sentinel settings.')
    if not path.exists():
        return []
    data = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(data, dict) or set(data) != {'keepRunning'}:
        raise ValueError('Invalid Sentinel settings.')
    return validate_exceptions(data['keepRunning'])


def validate_exceptions(values):
    if (not isinstance(values, list) or len(values) > 128
            or not all(isinstance(key, str) and 0 < len(key) <= 256 and ':' in key for key in values)
            or len(set(values)) != len(values)):
        raise ValueError('Choose managed apps to keep running.')
    return sorted(values)


def docker_policy(path):
    if path.is_symlink():
        raise ValueError('Invalid Docker settings.')
    if not path.exists():
        return {}
    return validate_docker_policy(json.loads(path.read_text(encoding='utf-8')))


def validate_docker_policy(data):
    # Consent belongs to immutable container IDs, never to a reusable project name.
    if not isinstance(data, dict) or len(data) > 128:
        raise ValueError('Invalid Docker settings.')
    seen = set()
    for key, app in data.items():
        if (not re.fullmatch('[a-f0-9]{64}', key) or not isinstance(app, dict)
                or set(app) != {'name', 'ids'} or not isinstance(app['name'], str)
                or not re.fullmatch('[A-Za-z0-9][A-Za-z0-9_.-]{0,255}', app['name'])
                or not isinstance(app['ids'], list) or not app['ids']):
            raise ValueError('Invalid Docker app.')
        for identity in app['ids']:
            if (not isinstance(identity, str) or not re.fullmatch('[a-f0-9]{64}', identity)
                    or identity in seen or len(seen) >= 512):
                raise ValueError('Invalid Docker container.')
            seen.add(identity)
    return data


def independent_states(identities, context_name):
    if not identities:
        return {}
    # Inspect only existing IDs. A deleted app must never block Orbis startup.
    existing = set(docker('ps', '-a', '--no-trunc', '--format', '{{.ID}}', context_name=context_name).splitlines())
    targets = sorted(existing.intersection(identities))
    if not targets:
        return {}
    template = ('[{{json .Id}},{{json .Name}},{{json .State.Status}},{{json .HostConfig.AutoRemove}},'
                '{{json .Config.Image}},{{json .Config.Labels}}]')
    states = {}
    for line in docker('container', 'inspect', '--format', template, *targets, context_name=context_name).splitlines():
        identity, name, state, automatic, image, labels = json.loads(line)
        name = name.lstrip('/')
        labels = labels or {}
        if (identity not in targets or automatic or name in SERVICES or name.startswith(('orbis-', 'runtipi-'))
                or name == 'orbis' or image.startswith(('ghcr.io/twentylines/orbis:', 'ghcr.io/twentylines/orbis@',
                                                       'ghcr.io/runtipi/runtipi:', 'ghcr.io/runtipi/runtipi@'))
                or labels.get('com.docker.compose.project') in ('runtipi', 'orbis')
                or labels.get('runtipi.managed', '').lower() == 'true'
                or labels.get('com.docker.compose.oneoff', '').lower() == 'true'
                or any(labels.get(key) for key in ('runtipi.appurn', 'io.orbis.role', 'com.docker.swarm.service.id'))):
            continue
        states[identity] = state
    return states


def independent_shutdown(previous):
    opted = docker_policy(POLICY.with_name('sentinel-docker.json'))
    states = independent_states([i for app in opted.values() for i in app['ids']], context)
    # A partially replaced project needs a fresh selection. Never start stopped siblings.
    return sorted(i for app in opted.values() if all(member in states for member in app['ids'])
                  for i in app['ids'] if states[i] == 'running' or i in previous)


def managed_apps(previous=()):
    protected = shutdown_policy(POLICY)
    # Recheck exceptions on retries, even for IDs in a partial shutdown.
    result = set(previous)
    for urn, containers in app_inventory(context).items():
        for identity, state in containers:
            if urn in protected:
                result.discard(identity)
            elif state in ('running', 'paused', 'restarting'):
                result.add(identity)
    return sorted(result)


def health(identity):
    return docker('inspect', '--format', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', identity)


def wait_ready(identity):
    end = time.monotonic() + 150
    while True:
        state = health(identity)
        if state == 'healthy':
            return
        if state in ('dead', 'exited') or time.monotonic() >= end:
            raise RuntimeError('Readiness check failed. Run orbis doctor and orbis logs.')
        time.sleep(.7)


def stop_containers(identities):
    if not identities:
        return
    docker('stop', '--time', '60', *identities, timeout=180)
    # A Docker list snapshot can briefly lag the stop acknowledgement.
    for _ in range(20):
        states = docker('inspect', '--format', '{{.State.Running}}', *identities).splitlines()
        if states == ['false'] * len(identities):
            return
        time.sleep(.15)
    raise RuntimeError('Some Orbis containers are still running. Check orbis status.')


def wake_suspended(target):
    # Let the suspension worker restore its own dependencies before any CLI
    # action. Otherwise its delayed wake can undo a subsequent full shutdown.
    if not re.fullmatch('[a-f0-9]{64}', target):
        return False
    sleep = 'orbis-sentinel-sleep-' + target + '.service'
    units = run('systemctl', 'list-units', '--state=active,deactivating', '--plain', '--no-legend',
                '--no-pager', sleep, 'orbis-sentinel-wake-*.service')
    for line in units.splitlines():
        unit = line.split()[0]
        if unit == sleep:
            scope = run('systemctl', 'show', '--value', '-p', 'BindsTo', unit)
            bound = re.fullmatch(r'docker-([a-f0-9]{64})[.]scope', scope)
            if not bound or bound[1] == target:
                raise RuntimeError('The suspension page could not be identified.')
            responder = bound[1]
            break
    else:
        return wake_legacy_worker(target, units)
    if run('systemctl', 'show', '--value', '-p', 'ActiveState', unit) == 'active':
        docker('stop', '--time', '2', responder, timeout=370)
    wait_for_wake(unit, target)
    return True


def wait_for_wake(unit, target):
    deadline = time.monotonic() + 370
    while run('systemctl', 'list-units', '--state=active,deactivating', '--plain', '--no-legend', '--no-pager', unit):
        if time.monotonic() > deadline:
            raise RuntimeError('Orbis is still starting.')
        time.sleep(.5)
    wait_ready(target)


def wake_legacy_worker(target, units):
    for line in units.splitlines():
        unit = line.split()[0]
        match = re.fullmatch(r'orbis-sentinel-wake-([a-f0-9-]{36})[.]service', unit)
        if not match:
            continue
        pid = run('systemctl', 'show', '--value', '-p', 'MainPID', unit)
        if not pid.isdecimal() or int(pid) <= 1:
            continue
        args = Path('/proc', pid, 'cmdline').read_bytes().decode().rstrip('\0').split('\0')
        if args[-3:-1] != [context, target] or not re.fullmatch('[a-f0-9]{64}', args[-1]):
            continue
        responder = args[-1]
        if docker('inspect', '--format', '{{.Name}}', responder) != '/orbis-sentinel-' + match[1].replace('-', ''):
            raise RuntimeError('The suspension page could not be identified.')
        docker('stop', '--time', '2', responder)
        wait_for_wake(unit, target)
        return True
    return False


def active_update_workers(operation, reconciliation):
    # These units have KillMode=control-group and Restart=no. Wait for
    # systemd to reap the entire group before re-reading Docker state.
    workers = run('systemctl', 'list-units', '--state=active,activating,deactivating,reloading', '--plain',
                  '--no-legend', '--no-pager', 'orbis-upgrade-*.service')
    owned = []
    for row in workers.splitlines():
        if not row.strip():
            continue
        name = row.split()[0]
        match = re.fullmatch(r'orbis-upgrade-(?:reconcile-)?([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.service', name)
        if (match and (operation is None or match[1] == operation)
                and (reconciliation is None or name.startswith('orbis-upgrade-reconcile-') == reconciliation)):
            owned.append(name)
    return owned


def stop_update_workers(operation=None, *, reconciliation=None):
    owned = active_update_workers(operation, reconciliation)
    if owned:
        run('systemctl', 'stop', *owned, timeout=180)
        if active_update_workers(operation, None):
            raise RuntimeError('An Orbis update worker is still running. Retry recovery.')
    return bool(owned)


def stop(full, stack, units, saved):
    if full:
        if stop_update_workers():
            stack = inventory(shutdown=True)
    elif HOST in units:
        require_idle()
    elif not saved:
        raise RuntimeError('Orbis Host is unavailable. Check orbis status before stopping.')
    if full:
        external = independent_shutdown(saved.get('docker', []))
        saved = {'units': sorted(set(units) | set(saved.get('units', []))),
                 'apps': managed_apps(saved.get('apps', []))}
        if external:
            saved['docker'] = external
        temp = STATE / 'resume.tmp'
        temp.write_text(json.dumps(saved))
        temp.replace(STATE / 'resume.json')
    if CORE in stack and stack[CORE][1] == 'running':
        with phase('Suspending Orbis'):
            stop_containers([stack[CORE][0]])
    if full:
        with phase('Stopping managed apps and services'):
            targets = [stack[name][0] for name in (PROXY, QUEUE, DB) if name in stack and stack[name][1] == 'running']
            if saved.get('docker'):
                stop_containers(saved['docker'])
            stop_containers(saved['apps'])
            stop_containers(targets)
            if units:
                run('systemctl', 'stop', *units, timeout=180)
    print('Orbis shut down.' if full or saved else 'Orbis suspended.')


def start(stack, units, saved, *, animate=True):
    cold = animate and bool(saved) and stack[CORE][1] != 'running'

    missing = sorted((set(saved.get('units', [])) | {HOST}) - set(units))
    docker_warning = False
    with startup_display() if cold else nullcontext(lambda _: None) as progress:
        progress('Starting Orbis services')
        if missing:
            run('systemctl', 'start', *missing, timeout=180)
        deps = [stack[n][0] for n in (DB, QUEUE) if n in stack and stack[n][1] != 'running']
        if deps:
            docker('start', *deps)
        wait_ready(stack[DB][0])
        if saved.get('apps'):
            progress('Resuming managed apps')
            docker('start', *saved['apps'], timeout=180)
        if saved.get('docker'):
            progress('Resuming selected Docker apps')
            try:
                states = independent_states(saved['docker'], context)
                resume = [key for key, state in states.items() if state == 'exited']
                if resume:
                    docker('start', *resume, timeout=180)
            except (OSError, ValueError, subprocess.SubprocessError):
                docker_warning = True
        progress('Connecting to the dashboard')
        for name in (CORE, PROXY):
            if stack[name][1] != 'running':
                docker('start', stack[name][0])
        wait_ready(stack[CORE][0])
    if docker_warning:
        print('Check Docker apps in Orbis. Some could not restart.')
    (STATE / 'resume.json').unlink(missing_ok=True)
    if (host_info().get('job') or {}).get('state') in ('interrupted', 'recovering', 'running'):
        print('Orbis is in maintenance. Run orbis recovery to check the update.')
        return
    ready()


def release_label(tag):
    path = (Path('/opt/orbis/host-service/orbis-release-policy.py')
            if Path(__file__).resolve() == COMMAND.resolve()
            else Path(__file__).with_name('orbis-release-policy.py'))
    policy = runpy.run_path(str(path))
    parsed = policy['parse_version'](tag)
    return policy['display_version'](parsed) if parsed else tag


def core_offer(status):
    # The dashboard owns channel selection and release ordering.
    offer = json.loads(docker('exec', CORE, 'orbis-cli', 'release'))
    if offer is None:
        return None
    policy = runpy.run_path('/opt/orbis/host-service/orbis-release-policy.py')
    if (not isinstance(offer, dict) or set(offer) - {'tag', 'installerRequired', 'installedStatus'}
            or not policy['is_published_release_tag'](offer.get('tag'))
            or ('installedStatus' in offer and offer['installedStatus'] not in ('critical', 'deprecated'))
            or ('installerRequired' in offer and offer['installerRequired'] is not True)
            or (policy['version_order'](offer['tag'], status['currentTag']) != 1
                and not (offer.get('installedStatus') and offer['tag'] == status['currentTag'] and not offer.get('installerRequired')))):
        raise ValueError('The release does not follow the installed version.')
    return offer


def update_request(action, payload):
    return json.loads(run('curl', '-fsS', '--max-time', '120', '--unix-socket', '/run/orbis/host.sock',
                          '-H', 'Content-Type: application/json', '--data', json.dumps(payload),
                          'http://localhost/v1/' + action, timeout=125))


def update_orbis(check_only):
    status = host_info()
    if not (status.get('enrolled') and status.get('imageMatches') and status.get('coreHealth') == 'healthy'):
        raise RuntimeError('Check the installation with orbis doctor before updating.')
    offer = core_offer(status)
    if offer is None:
        print('Orbis is up to date.')
        return 0
    tag = offer.get('tag')
    if offer.get('installedStatus') == 'critical':
        print('Security warning: this build has a critical vulnerability.')
    elif offer.get('installedStatus') == 'deprecated':
        print('This build is deprecated. Automatic updates may no longer work.')
    if tag == status.get('currentTag'):
        print('No newer release is available on this channel.')
        return 0
    if offer.get('installerRequired'):
        print('Installer required for Orbis ' + release_label(tag) + '. Back up your data and run the CLI installer on this server.')
        print('https://github.com/twentylines/orbis#install')
        return 0
    build = offer.get('buildNumber')
    print('Update available  Orbis ' + release_label(tag) + (f'  Build {build}' if build else ''))
    if check_only or not sys.stdin.isatty():
        return 0
    with phase('Checking the release and available storage'):
        plan = update_request('plan', {'tag': tag})
        if (not plan.get('canDownload') or plan.get('currentTag') != status['currentTag']
                or plan.get('targetTag') != tag or not plan.get('planId')
                or (offer.get('digest') and plan.get('targetDigest') != offer['digest'])):
            raise RuntimeError('The release changed. Check for updates again.')
    if plan.get('appsMustBeStopped') is not False:
        raise RuntimeError('Review the apps that need to stop in Updates before installing.')
    if input('Orbis will restart. Install now? [y/N] ').strip().lower() not in ('y', 'yes'):
        return 0
    with phase('Downloading Orbis'):
        deadline = time.monotonic() + 14 * 60
        while True:
            state = update_request('download', {'planId': plan['planId']}).get('state')
            if state == 'ready':
                break
            if state != 'downloading' or time.monotonic() >= deadline:
                raise RuntimeError('Download did not finish. No update was started.')
            time.sleep(1)
    try:
        job = update_request('apply', {'planId': plan['planId']})
    except (ValueError, subprocess.SubprocessError) as error:
        raise RuntimeError('Check progress in Updates before trying again.') from error
    if job.get('jobId') != plan['planId'] or job.get('state') != 'running':
        raise RuntimeError('Check progress in Updates before trying again.')
    print('Updating Orbis  ' + address() + '/updates')
    return 0


def app_command(args):
    interactive = args == ['reset-password']
    command = ['docker', '--context', context, 'exec']
    if interactive:
        command += ['-it']
    # A separately installed companion can bridge older dashboards during a rolling upgrade.
    bridge = Path('/usr/local/libexec/orbis-cli.mjs')
    if (not interactive and bridge.is_file() and 'app update all' not in docker('exec', CORE, 'orbis-cli', '--help')):
        with bridge.open('rb') as source:
            return subprocess.call([*command, '-i', '-w', '/app', CORE, 'node', '--input-type=module', '-', *args], stdin=source)
    return subprocess.call([*command, CORE, 'orbis-cli', *args])


def logs(args):
    follow = '-f' in args
    names = [arg for arg in args if arg != '-f'] or ['core']
    targets = dict(core=CORE, proxy=PROXY, db=DB, queue=QUEUE, host=HOST, sentinel='orbis-sentinel.service')
    if len(names) != 1 or names[0] not in targets:
        raise ValueError('Unknown log source. See orbis help.')
    target = targets[names[0]]
    flags = ['-f'] if follow else []
    if target in UNITS:
        return subprocess.call(['journalctl', '--no-pager', '-n', '80', '-u', target, *flags])
    return subprocess.call(['docker', '--context', context, 'logs', '--tail', '80', *flags, target])


def acquire_command_lock(lock, command):
    # Never break an existing lock. Shutdown can follow a concurrent start.
    deadline = None
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            if command not in ('start', 'resume', 'shutdown'):
                raise RuntimeError('Another Orbis command is running. Try again when it finishes.') from None
            if deadline is None:
                print('Waiting for the current Orbis command to finish…', flush=True)
                deadline = time.monotonic() + 180
            if time.monotonic() >= deadline:
                raise RuntimeError('Still busy after 3 minutes. Check orbis status before trying again.') from None
            time.sleep(.2)


@contextmanager
def command_lock(command):
    STATE.mkdir(mode=0o700, exist_ok=True)
    if STATE.is_symlink() or STATE.stat().st_uid != STATE_OWNER or STATE.stat().st_mode & 0o077:
        raise RuntimeError('The Orbis CLI state directory must be private to root.')
    with (STATE / 'lock').open('a') as lock:
        acquire_command_lock(lock, command)
        yield


def main(args):
    global root, context
    command, *rest = args or ['start']
    if command in ('help', '--help', '-h'):
        print(HELP)
        return 0
    if command == 'app' and rest in ([], ['help'], ['-h'], ['--help']):
        print(APP_HELP)
        return 0
    if command in ('--version', '-v'):
        command = 'version'
    if command not in ('start', 'resume', 'shutdown', 'suspend', 'restart', 'version', 'status', 'doctor',
                       'url', 'logs', 'apps', 'app', 'update', 'backup', 'reset-password', 'recovery', 'normalize'):
        raise ValueError('Unknown command. Run orbis help.')
    if rest and command not in ('logs', 'app', 'update', 'backup', 'normalize') and args != ['recovery', 'enroll']:
        raise ValueError('Unexpected argument. Run orbis help.')
    if os.geteuid() != 0:
        if (not args and interactive() and sys.stdin.isatty() and not os.getenv('SSH_CONNECTION')
                and not os.getenv('SSH_TTY') and (os.getenv('DISPLAY') or os.getenv('WAYLAND_DISPLAY'))
                and Path('/usr/bin/xdg-open').is_file()):
            return local_start()
        os.execv('/usr/bin/sudo', ['sudo', '--', str(COMMAND), *args])
    os.environ['PATH'] = '/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bin'
    os.umask(0o077)
    service = '/opt/orbis/host-service/orbis-host-service.py'
    if command == 'recovery' and not rest:
        return subprocess.call(['/usr/bin/python3', '-I', '-B', service, '--sentinel'])
    env = Path('/etc/orbis/host-service.env')
    root = Path(setting(env, 'ORBIS_ROOT', ''))
    context = setting(env, 'ORBIS_DOCKER_CONTEXT', 'default')
    if not root.is_absolute():
        raise ValueError('Orbis Host is not configured.')
    if command == 'recovery':
        return subprocess.call(['/usr/bin/python3', '-I', '-B', service, '--sentinel-enroll', str(root), context])
    if command == 'url':
        print(address())
        return 0
    if command == 'logs':
        return logs(rest)
    if command == 'normalize':
        if rest not in ([], ['--check'], ['--apply'], ['--json'], ['--check', '--json'], ['--apply', '--json']):
            raise RuntimeError('Usage: orbis normalize [--check|--apply] [--json]')
        apply_changes = '--apply' in rest
        as_json = '--json' in rest
        result = normalize_installation(root, context=context, dry_run=not apply_changes)
        if as_json:
            print(json.dumps(result, indent=2, sort_keys=True))
        else:
            print(format_normalization_report(result))
        return 0
    if command in ('apps', 'app', 'update', 'backup', 'reset-password'):
        if inventory()[CORE][1] != 'running':
            raise RuntimeError('Run orbis to start the dashboard first.')
        if command == 'update' and rest in ([], ['--check']):
            return update_orbis(check_only=bool(rest))
        return app_command((['app'] if command in ('update', 'backup') else []) + args)
    if command in ('status', 'doctor', 'version'):
        stack, units = inventory(), active_units()
        info = host_info() if HOST in units else {}
        print('Orbis  ' + release_label(info.get('currentTag') or setting(root / '.env', 'RUNTIPI_VERSION', 'offline')))
        if command == 'version':
            return 0
        for name, (_, state) in stack.items():
            print(f'{name.replace("runtipi", "orbis"):24} {state}')
        print(f'{"Host":24} {"active" if HOST in units else "offline"}')
        print(f'{"Sentinel":24} {"active" if "orbis-sentinel.service" in units else "offline"}')
        dashboard = (info.get('coreHealth') or 'unknown') if stack[CORE][1] == 'running' else 'offline'
        print(f'{"Dashboard":24} {dashboard}  {address()}')
        if command == 'doctor':
            ok = info.get('enrolled') and info.get('imageMatches') and info.get('coreHealth') == 'healthy'
            print('Host verified the running image.' if ok else 'Check enrollment, image and dashboard health.')
            return int(not ok or any(state != 'running' for _, state in stack.values()))
        return 0
    with command_lock(command):
        if command != 'shutdown' and _normalization_journal(root, context).exists():
            raise RuntimeError('Queue retirement was interrupted. Run orbis normalize --apply to recover it first.')
        stack = inventory(shutdown=True) if command == 'shutdown' else inventory()
        units = active_units()
        path = STATE / 'resume.json'
        saved = json.loads(path.read_text()) if path.exists() else {}
        if command not in ('suspend', 'shutdown') and not saved and stack[CORE][1] == 'exited' and wake_suspended(stack[CORE][0]):
            stack, units = inventory(), active_units()
            if command in ('start', 'resume', 'restart'):
                ready()
                return 0
        if command == 'suspend':
            receipt = json.loads(run('curl', '-fsS', '--max-time', '60', '--unix-socket', '/run/orbis/host.sock',
                                     '-H', 'Content-Type: application/json', '--data', '{"action":"suspend"}',
                                     'http://localhost/v1/recovery/control', timeout=65))
            if receipt.get('state') != 'accepted':
                raise RuntimeError('The suspension page could not be prepared.')
            print('Suspending Orbis. Press power in your browser to wake it.')
            return 0
        if command in ('shutdown', 'restart'):
            stop(command == 'shutdown', stack, units, saved)
            if command != 'restart':
                return 0
            stack = inventory()
        start(stack, units, saved, animate=command == 'start')
    return 0


NORMALIZE_SCHEMA = 'orbis.compose-normalization.v1'
LEGACY_QUEUE_ENV_KEYS = ('RABBITMQ_HOST', 'RABBITMQ_USERNAME', 'RABBITMQ_PASSWORD')


def _norm_docker(ctx: str, args: list[str], cwd: Path | None = None, *, timeout: int = 30) -> subprocess.CompletedProcess[str]:
    cmd = ['docker', '--context', ctx]
    cmd.extend(args)
    return subprocess.run(cmd, cwd=cwd, text=True, capture_output=True, check=False, timeout=timeout)


def _norm_compose_cmd(install_root: Path, compose_override: Path | None = None) -> list[str]:
    files = [
        p for p in (
            install_root / 'docker-compose.yml',
            install_root / 'user-config' / 'tipi-compose.yml',
            install_root / 'orbis-host-compose.yml',
            install_root / 'orbis-compose.yml',
        )
        if p.is_file() and not p.is_symlink()
    ]
    if compose_override is not None:
        files = [compose_override, *[p for p in files if p.name != 'docker-compose.yml']]
    cmd = ['compose', '--project-name', 'runtipi']
    if (install_root / '.env').is_file():
        cmd.extend(['--env-file', str(install_root / '.env')])
    for path in files:
        cmd.extend(['-f', str(path)])
    return cmd


def normalize_compose_document(doc: dict) -> tuple[dict, list[str]]:
    """Return a normalized copy of a parsed Compose dict and a list of changes."""
    updated = copy.deepcopy(doc)
    changes: list[str] = []
    services = updated.get('services')
    if not isinstance(services, dict):
        return updated, changes
    if QUEUE in services:
        del services[QUEUE]
        changes.append('removed legacy service runtipi-queue')
    core = services.get(CORE)
    if isinstance(core, dict):
        depends = core.get('depends_on')
        if isinstance(depends, dict) and QUEUE in depends:
            del depends[QUEUE]
            changes.append('removed runtipi-queue from runtipi.depends_on')
        elif isinstance(depends, list) and QUEUE in depends:
            core['depends_on'] = [item for item in depends if item != QUEUE]
            changes.append('removed runtipi-queue from runtipi.depends_on')
        env = core.get('environment')
        if isinstance(env, dict):
            removed = [key for key in LEGACY_QUEUE_ENV_KEYS if key in env]
            for key in removed:
                del env[key]
            if removed:
                changes.append(f"removed legacy RabbitMQ env keys ({', '.join(removed)}) from runtipi")
        elif isinstance(env, list):
            kept, removed = [], []
            for entry in env:
                key = str(entry).split('=', 1)[0].strip()
                (removed if key in LEGACY_QUEUE_ENV_KEYS else kept).append(key if key in LEGACY_QUEUE_ENV_KEYS else entry)
            if removed:
                core['environment'] = kept
                changes.append(f"removed legacy RabbitMQ env keys ({', '.join(removed)}) from runtipi")
    return updated, changes


def normalize_yaml_text(text: str) -> tuple[str, list[str]]:
    """Deterministically strip legacy runtipi-queue blocks/dependencies from YAML Compose files."""
    def indent_of(s: str) -> int:
        return len(s) - len(s.lstrip(' '))

    lines = text.splitlines(keepends=True)
    out: list[str] = []
    changes: list[str] = []
    i = 0
    in_services = False
    services_indent = -1
    current_service: str | None = None
    service_indent = -1
    in_depends = False
    depends_indent = -1
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if not stripped or stripped.startswith('#'):
            out.append(line)
            i += 1
            continue
        indent = indent_of(line)
        if indent == 0 and re.match(r'^services\s*:', stripped):
            in_services, services_indent, current_service, in_depends = True, indent, None, False
            out.append(line)
            i += 1
            continue
        if in_services and indent <= services_indent and not stripped.startswith('-'):
            in_services, current_service, in_depends = False, None, False
        if in_services:
            if current_service is None or indent <= service_indent:
                match = re.match(r'^([a-zA-Z0-9_.-]+)\s*:\s*$', stripped)
                if match:
                    svc = match.group(1)
                    if svc == QUEUE:
                        block_indent = indent
                        i += 1
                        while i < len(lines):
                            nxt = lines[i]
                            nxt_s = nxt.strip()
                            if nxt_s and not nxt_s.startswith('#') and indent_of(nxt) <= block_indent:
                                break
                            i += 1
                        changes.append('removed legacy service runtipi-queue')
                        continue
                    current_service, service_indent, in_depends = svc, indent, False
                    out.append(line)
                    i += 1
                    continue
            if current_service == CORE:
                if in_depends and indent <= depends_indent:
                    in_depends = False
                if re.match(r'^depends_on\s*:', stripped):
                    in_depends, depends_indent = True, indent
                    out.append(line)
                    i += 1
                    continue
                if in_depends:
                    if re.match(r'^-\s*runtipi-queue\s*$', stripped):
                        changes.append('removed runtipi-queue from runtipi.depends_on')
                        i += 1
                        continue
                    if re.match(r'^runtipi-queue\s*:', stripped):
                        dep_indent = indent
                        i += 1
                        while i < len(lines):
                            nxt = lines[i]
                            nxt_s = nxt.strip()
                            if nxt_s and not nxt_s.startswith('#') and indent_of(nxt) <= dep_indent:
                                break
                            i += 1
                        changes.append('removed runtipi-queue from runtipi.depends_on')
                        continue
                if re.match(r'^(?:-\s*)?(?:RABBITMQ_HOST|RABBITMQ_USERNAME|RABBITMQ_PASSWORD)\s*[:=]', stripped):
                    changes.append('removed legacy RabbitMQ env entry from runtipi')
                    i += 1
                    continue
        out.append(line)
        i += 1
    return ''.join(out), list(dict.fromkeys(changes))


def scan_app_compose_drift(install_root: Path) -> list[dict[str, str]]:
    """Read-only scan of per-app overrides for stale Traefik ACME labels on non-exposed apps."""
    advisories: list[dict[str, str]] = []
    apps_dir = install_root / 'apps'
    if not apps_dir.is_dir():
        return advisories
    for config_path in sorted(apps_dir.glob('*/*/config.json')):
        if config_path.is_symlink() or not config_path.is_file():
            continue
        try:
            cfg = json.loads(config_path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            continue
        if not isinstance(cfg, dict) or cfg.get('exposed') is True:
            continue
        app_dir = config_path.parent
        app_id = f'{app_dir.parent.name}/{app_dir.name}'
        for compose_name in ('docker-compose.yml', 'docker-compose.generated.yml'):
            compose_path = app_dir / compose_name
            if not compose_path.is_file() or compose_path.is_symlink():
                continue
            try:
                body = compose_path.read_text(encoding='utf-8', errors='ignore')
            except OSError:
                continue
            if 'tls.certresolver' in body and 'myresolver' in body:
                advisories.append({
                    'app': app_id,
                    'file': str(compose_path),
                    'issue': 'stale-acme-certresolver',
                    'message': (
                        f'Non-exposed app {app_id} still carries a Traefik ACME certresolver label in '
                        f'{compose_name}; review or re-save app settings when convenient.'
                    ),
                })
                break
    return advisories


def _checked_docker(root, ctx, args, timeout=30):
    result = _norm_docker(ctx, args, cwd=root, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f'Docker {args[0]} failed: {result.stderr.strip()}')
    return result.stdout.strip()


def _inspect_service(root, ctx, name):
    res = _norm_docker(ctx, ['container', 'inspect', name], cwd=root)
    if res.returncode:
        if name == QUEUE and re.search(r'No such (?:container|object): runtipi-queue\s*$', res.stderr):
            return None
        raise RuntimeError(f'Could not verify {name}: {res.stderr.strip()}')
    row, = json.loads(res.stdout)
    labels = row['Config']['Labels']
    if (not re.fullmatch('[a-f0-9]{64}', row['Id']) or row['Name'] != '/' + name
            or labels.get('com.docker.compose.project') != 'runtipi'
            or labels.get('com.docker.compose.service') != name
            or labels.get('com.docker.compose.project.working_dir') != str(root)):
        raise RuntimeError(f'Cannot verify ownership of {name}.')
    return row


def _rabbit(root, ctx, cid, action, *fields):
    args = ['exec', cid, 'rabbitmqctl', '-q', action]
    if not fields:
        return _checked_docker(root, ctx, args)
    rows = json.loads(_checked_docker(root, ctx, [*args, '--formatter', 'json', *fields]))
    if not isinstance(rows, list) or any(not isinstance(row, dict) or not set(fields) <= row.keys() for row in rows):
        raise RuntimeError('Could not verify RabbitMQ inventory.')
    return rows


def _require_idle_broker(root, ctx, cid):
    if _rabbit(root, ctx, cid, 'list_connections', 'name'):
        raise RuntimeError('RabbitMQ still has connected clients.')
    if _rabbit(root, ctx, cid, 'list_vhosts', 'name') != [{'name': '/'}]:
        raise RuntimeError('Unexpected RabbitMQ virtual hosts.')
    counts = ('messages_ready', 'messages_unacknowledged', 'consumers')
    for row in _rabbit(root, ctx, cid, 'list_queues', 'name', *counts):
        if any(type(row[field]) is not int or row[field] < 0 for field in counts):
            raise RuntimeError('Could not verify RabbitMQ counts.')
        if any(row[field] for field in counts):
            raise RuntimeError('RabbitMQ still has queued or unacknowledged messages or active consumers.')


def _require_idle_database(root, ctx, db, user, database, live=False):
    def scalar(sql):
        args = ['exec', db, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', database, '-tAc', sql]
        return _checked_docker(root, ctx, args, 15)

    listeners = scalar("SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE application_name='orbis-queue-listener'")
    if live:
        if not re.fullmatch('[1-9][0-9]*', listeners):
            raise RuntimeError('The dashboard is not using its PostgreSQL queue yet.')
        return
    if listeners != '0':
        raise RuntimeError('A PostgreSQL queue worker is still connected.')

    exists = scalar("SELECT to_regclass('public.orbis_queue_jobs') IS NOT NULL")
    if exists == 'f':
        return
    if exists != 't' or scalar("SELECT count(*) FROM public.orbis_queue_jobs WHERE status IN ('pending', 'processing')") != '0':
        raise RuntimeError('PostgreSQL queue is busy or could not be verified.')


def _parse_compose_file(path: Path) -> tuple[bool, dict | None, str]:
    raw = path.read_text(encoding='utf-8')
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return True, parsed, raw
    except ValueError:
        pass
    return False, None, raw


def inspect_installation(install_root: Path, context: str = 'default') -> dict:
    """Read-only inspection of Compose layout, legacy RabbitMQ presence, and per-app drift."""
    install_root = Path(install_root).resolve()
    compose_path = install_root / 'docker-compose.yml'
    if not compose_path.is_file() or compose_path.is_symlink():
        raise ValueError(f'Missing regular docker-compose.yml under {install_root}')
    is_json, parsed, raw = _parse_compose_file(compose_path)
    if is_json and parsed is not None:
        _, compose_changes = normalize_compose_document(parsed)
        services = parsed.get('services', {}) if isinstance(parsed.get('services'), dict) else {}
    else:
        _, compose_changes = normalize_yaml_text(raw)
        services = {}
        cfg_res = _norm_docker(context, _norm_compose_cmd(install_root) + ['config', '--format', 'json'], cwd=install_root)
        if cfg_res.returncode == 0:
            try:
                services = json.loads(cfg_res.stdout).get('services', {})
            except ValueError:
                services = {}
    queue_container = _inspect_service(install_root, context, QUEUE)
    queue_ports = sorted(((queue_container.get('HostConfig') or {}).get('PortBindings') or {}).keys()) if queue_container else []
    db_svc = services.get(DB, {}) if isinstance(services, dict) else {}
    db_ports = db_svc.get('ports') or []
    db_nets = db_svc.get('networks') or []
    db_net_names = list(db_nets.keys()) if isinstance(db_nets, dict) else list(db_nets) if isinstance(db_nets, list) else []
    drift = scan_app_compose_drift(install_root)
    return {
        'schema': NORMALIZE_SCHEMA,
        'root': str(install_root),
        'composeFormat': 'json' if is_json else 'yaml',
        'needsNormalization': bool(compose_changes or queue_container is not None),
        'legacyQueueInCompose': bool(compose_changes),
        'plannedComposeChanges': compose_changes,
        'legacyQueueContainer': {
            'id': queue_container['Id'],
            'status': (queue_container.get('State') or {}).get('Status'),
            'hostPorts': queue_ports,
        } if queue_container else None,
        'databaseIsolation': {'networks': db_net_names, 'hasHostPorts': bool(db_ports)},
        'appDriftWarnings': drift,
    }


def _sync_directory(directory):
    fd = os.open(directory, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _publish(path, body, mode=0o600):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(body)
            tmp.flush()
            os.fchmod(tmp.fileno(), mode)
            os.fsync(tmp.fileno())
            os.replace(tmp.name, path)
            _sync_directory(path.parent)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def _normalization_journal(root, ctx):
    return STATE / ('normalize-' + hashlib.sha256(f'{root}\0{ctx}'.encode()).hexdigest() + '.json')


def _compose_enrollment(root):
    path = root / HOST_STATE
    if path.is_symlink():
        raise RuntimeError('The Host enrollment could not be verified.')
    if not path.exists():
        return None
    state = json.loads(path.read_bytes())
    if state.get('schema') != 'orbis.host.v1':
        raise RuntimeError('This restored installation has a sealed Compose file, so RabbitMQ was kept.')
    return state


def _enroll_compose(root, digest, known):
    state = _compose_enrollment(root)
    if state is None:
        return
    if state['files']['docker-compose.yml'] not in known:
        raise RuntimeError('The Host enrollment changed during normalization.')
    if state['files']['docker-compose.yml'] != digest:
        state['files']['docker-compose.yml'] = digest
        _publish(root / HOST_STATE, (json.dumps(state, indent=2) + '\n').encode())


def _recover_normalization(root, ctx, journal):
    # Never roll back a completed removal, even if Docker lost its reply.
    saved = json.loads(journal.read_bytes())
    compose = root / 'docker-compose.yml'
    queue = _inspect_service(root, ctx, QUEUE)
    backup = root / saved['backup']
    if not backup.is_file() or backup.is_symlink() or not compose.is_file() or compose.is_symlink():
        raise RuntimeError('The Compose file or its backup could not be verified.')
    original = backup.read_bytes()
    if (hashlib.sha256(original).hexdigest() != saved['original']
            or hashlib.sha256(compose.read_bytes()).hexdigest() not in (saved['original'], saved['candidate'])):
        raise RuntimeError('Compose changed during normalization. Review the preserved backup.')
    if queue is not None:
        if queue['Id'] != saved['id']:
            raise RuntimeError('Legacy queue identity changed. Review the preserved backup.')
        if compose.read_bytes() != original:
            _publish(compose, original, saved['mode'])
        _enroll_compose(root, saved['original'], (saved['original'], saved['candidate']))
        if queue['State']['Status'] == 'exited':
            _checked_docker(root, ctx, ['start', queue['Id']], 60)
            _checked_docker(root, ctx, ['exec', queue['Id'], 'rabbitmqctl', 'await_startup'], 60)
        _rabbit(root, ctx, queue['Id'], 'resume_listeners')
    elif hashlib.sha256(compose.read_bytes()).hexdigest() != saved['candidate']:
        raise RuntimeError('Legacy queue disappeared before Compose was updated.')
    else:
        _enroll_compose(root, saved['candidate'], (saved['original'], saved['candidate']))
    journal.unlink()
    _sync_directory(journal.parent)
    if queue is not None:
        backup.unlink()
    return queue is None


def _normalization_stack(root, ctx, live=False):
    core = _inspect_service(root, ctx, CORE)
    db = _inspect_service(root, ctx, DB)
    queue = _inspect_service(root, ctx, QUEUE)
    if core['State']['Status'] != ('running' if live else 'exited') or db['State']['Status'] != 'running':
        raise RuntimeError('The dashboard and PostgreSQL must be running before retiring RabbitMQ.' if live else
                           'Stop the dashboard and keep PostgreSQL running before retiring RabbitMQ.')
    if not queue or queue['State']['Status'] != 'running':
        raise RuntimeError('The legacy broker must be running to verify its queue.')
    image, = json.loads(_checked_docker(root, ctx, ['image', 'inspect', core['Image']]))
    if image['Id'] != core['Image'] or (image['Config'].get('Labels') or {}).get('io.orbis.queue.backend') != 'postgres.v1':
        raise RuntimeError('Upgrade to an Orbis dashboard with PostgreSQL queue support first.')
    env = dict(item.split('=', 1) for item in core['Config'].get('Env', []) if '=' in item)
    for key in ('POSTGRES_HOST', 'POSTGRES_USERNAME', 'POSTGRES_DBNAME'):
        env[key] = setting(root / '.env', key, env.get(key, DB if key == 'POSTGRES_HOST' else 'tipi'))
    user, database = env['POSTGRES_USERNAME'], env['POSTGRES_DBNAME']
    if env['POSTGRES_HOST'] != DB or any(not re.fullmatch('[A-Za-z_][A-Za-z0-9_]{0,62}', key) for key in (user, database)):
        raise RuntimeError('Cannot verify the local PostgreSQL queue database.')
    return core['Id'], db['Id'], queue['Id'], core['Config']['Image'], user, database


def _normalize_locked(root, ctx, live=False):
    journal = _normalization_journal(root, ctx)
    if journal.exists():
        _recover_normalization(root, ctx, journal)
    report = inspect_installation(root, ctx)
    if not report['needsNormalization']:
        return {**report, 'applied': False, 'backupPath': None, 'retiredContainer': False}
    stack = _normalization_stack(root, ctx, live)
    _, db, cid, image, user, database = stack
    compose = root / 'docker-compose.yml'
    original = compose.read_bytes()
    raw = original.decode()
    mode = compose.stat().st_mode & 0o777
    enrolled = _compose_enrollment(root)
    if enrolled is not None and enrolled['files']['docker-compose.yml'] != hashlib.sha256(original).hexdigest():
        raise RuntimeError('Compose changed since Orbis enrolled this installation.')
    if report['composeFormat'] == 'json':
        updated, changes = normalize_compose_document(json.loads(raw))
        candidate = (json.dumps(updated, indent=2) + '\n').encode() if changes else original
    else:
        candidate = normalize_yaml_text(raw)[0].encode()

    def resolved(file):
        cmd = _norm_compose_cmd(root, file) + ['config', '--format', 'json']
        return json.loads(_checked_docker(root, ctx, cmd))

    with tempfile.NamedTemporaryFile(dir=root, suffix='.yml') as tmp:
        tmp.write(candidate)
        tmp.flush()
        intended, _ = normalize_compose_document(resolved(compose))
        actual = resolved(Path(tmp.name))
        if QUEUE in actual['services'] or QUEUE in (actual['services'][CORE].get('depends_on') or {}):
            raise RuntimeError('Normalized Compose still refers to RabbitMQ.')
        # Values inherited from .env survive the edit. They are unused without the broker.
        actual, _ = normalize_compose_document(actual)
        if actual != intended or actual['services'][CORE]['image'] != image:
            raise RuntimeError('Normalized Compose does not match the installed services.')
    _require_idle_database(root, ctx, db, user, database, live)
    backup = root / f'.orbis-normalize-backup-{time.time_ns()}.yml'
    _publish(backup, original)
    saved = dict(backup=backup.name, mode=mode, id=cid, original=hashlib.sha256(original).hexdigest(),
                 candidate=hashlib.sha256(candidate).hexdigest())
    _publish(journal, json.dumps(saved).encode())
    try:
        _rabbit(root, ctx, cid, 'suspend_listeners')
        _require_idle_broker(root, ctx, cid)
        if _normalization_stack(root, ctx, live) != stack:
            raise RuntimeError('The installation changed during normalization.')
        _require_idle_database(root, ctx, db, user, database, live)
        _checked_docker(root, ctx, ['stop', cid], 60)
        if compose.is_symlink() or compose.read_bytes() != original:
            raise RuntimeError('Compose changed during normalization.')
        if candidate != original:
            _publish(compose, candidate, mode)
            _enroll_compose(root, saved['candidate'], (saved['original'],))
        _checked_docker(root, ctx, ['rm', cid])
    except BaseException as error:
        committed = _recover_normalization(root, ctx, journal)
        if not committed or not isinstance(error, (RuntimeError, subprocess.SubprocessError)):
            raise
    else:
        journal.unlink()
        _sync_directory(journal.parent)
    return {**inspect_installation(root, ctx), 'applied': True, 'composeUpdated': candidate != original,
            'backupPath': str(backup), 'retiredContainer': True}


def normalize_installation(install_root: Path, context: str = 'default', *, dry_run: bool = False) -> dict:
    root = Path(install_root).resolve()
    if dry_run:
        return {**inspect_installation(root, context), 'recoveryRequired': _normalization_journal(root, context).exists()}
    host = (Path('/opt/orbis/host-service/orbis-host.py') if Path(__file__).resolve() == COMMAND.resolve()
            else Path(__file__).with_name('orbis-host.py'))
    with command_lock('normalize'), runpy.run_path(str(host))['host_lock'](root):
        return _normalize_locked(root, context)


def recover_legacy_queue(root: Path, ctx: str) -> None:
    """Settle an interrupted retirement. The caller holds the Host lock."""
    root = Path(root).resolve()
    journal = _normalization_journal(root, ctx)
    if journal.exists():
        with command_lock('normalize'):
            _recover_normalization(root, ctx, journal)


def retire_legacy_queue(root: Path, ctx: str) -> dict:
    """Retire RabbitMQ behind a running PostgreSQL-queue dashboard. The caller holds the Host lock."""
    root = Path(root).resolve()
    if not _normalization_journal(root, ctx).exists() and _inspect_service(root, ctx, QUEUE) is None:
        return {'needsNormalization': False, 'applied': False}
    with command_lock('normalize'):
        return _normalize_locked(root, ctx, live=True)


def format_normalization_report(report: dict) -> str:
    lines = [f"Orbis Compose normalization ({report['root']})"]
    if report.get('recoveryRequired'):
        lines.append('Status: interrupted queue retirement. Run orbis normalize --apply to recover.')
    elif report.get('applied'):
        lines.append('Status: normalized cleanly')
        if report.get('composeUpdated'):
            lines.append(f"  - Updated docker-compose.yml (backup: {report.get('backupPath')})")
        if report.get('retiredContainer'):
            lines.append('  - Retired legacy runtipi-queue container')
    elif report.get('needsNormalization'):
        lines.append('Status: legacy RabbitMQ layout detected (run with --apply to normalize)')
        for item in report.get('plannedComposeChanges', []):
            lines.append(f'  - Compose: {item}')
        if report.get('legacyQueueContainer'):
            qc = report['legacyQueueContainer']
            lines.append(f"  - Container: runtipi-queue ({qc['status']}, hostPorts={qc['hostPorts']})")
    else:
        lines.append('Status: already canonical (no legacy runtipi-queue)')
    warnings = report.get('appDriftWarnings') or []
    if warnings:
        lines.append(f'Per-app advisories ({len(warnings)} — untouched; operator review recommended):')
        for adv in warnings:
            lines.append(f"  - {adv['message']}")
    return '\n'.join(lines)


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(f'Orbis failed — {error}')
