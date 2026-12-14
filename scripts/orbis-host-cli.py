#!/usr/bin/python3 -I
# Orbis managed host command
"""Local Linux operator commands. Never create, remove or recreate workloads."""
import fcntl
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import threading
import time
from contextlib import contextmanager

COMMAND = Path('/usr/local/bin/orbis')
STATE = Path('/var/lib/orbis-cli')
HOST = 'orbis-host.service'
UNITS = {HOST, 'orbis-sentinel.service', 'orbis-sentinel.socket', 'orbis-local-ota.service',
         *(f'orbis-lan@{port}.{kind}' for kind in ('service', 'socket') for port in (80, 443))}
CORE, DB, QUEUE, PROXY = 'runtipi', 'runtipi-db', 'runtipi-queue', 'runtipi-reverse-proxy'
SERVICES = (DB, QUEUE, CORE, PROXY)
HELP = """Orbis   /   Local operator

  orbis                       Start or resume Orbis
  orbis suspend               Pause the dashboard and leave apps online
  orbis shutdown              Stop Orbis, managed apps, Host and Sentinel
  orbis restart               Restart the dashboard
  orbis status                Show services and dashboard health
  orbis doctor                Check the local installation
  orbis recovery              Check or recover an interrupted update
  orbis recovery enroll       Set up browser recovery on a prepared host
  orbis url | version         Show the dashboard address or release
  orbis logs [core|proxy|db|queue|host|sentinel] [-f]

  orbis apps                  List installed apps and IDs
  orbis app start|stop|restart ID
  orbis backup ID             Back up an app
  orbis update ID             Back up and update one app
  orbis update all            Queue eligible app updates
  orbis reset-password        Reset the operator password interactively

Use app-id:store-id for ID. Run orbis help to see this list.
Shutdown leaves Linux and Docker running. It does not disable boot services."""


def run(*args, **options):
    return subprocess.check_output(args, text=True, timeout=options.pop('timeout', 45), **options).strip()


def docker(*args, **options):
    return run('docker', '--context', context, *args, **options)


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


@contextmanager
def phase(label):
    done = threading.Event()

    def spin():
        frames = ('⠋⠁', '⠙⠂', '⠹⠄', '⠸⡀', '⠴⠄', '⠦⠂', '⠧⠁', '⠏⠈')
        i = 0
        while not done.is_set():
            print(f'\r  {frames[i % len(frames)]}  {label}', end='', flush=True)
            i += 1
            done.wait(.08)

    animated = sys.stdout.isatty() and os.getenv('TERM') != 'dumb' and sys.stdout.encoding.lower() == 'utf-8'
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


def inventory():
    template = ('{{.Names}}\t{{.ID}}\t{{.State}}\t{{.Label "com.docker.compose.service"}}'
                '\t{{.Label "com.docker.compose.project.working_dir"}}')
    result = {}
    for row in docker('ps', '-a', '--no-trunc', '--filter', 'label=com.docker.compose.project=runtipi',
                      '--format', template).splitlines():
        name, identity, state, service, directory = row.split('\t')
        if name == service and name in SERVICES and Path(directory) == root:
            result[name] = (identity, state)
    if set(result) != set(SERVICES):
        raise RuntimeError('The Orbis Compose stack is incomplete or belongs to another directory.')
    return result


def managed_apps():
    template = '{{.ID}} {{.Label "runtipi.appurn"}} {{.Label "com.docker.compose.project"}}'
    rows = docker('ps', '--no-trunc', '--filter', 'label=runtipi.managed=true',
                  '--filter', 'label=runtipi.appurn', '--format', template)
    return [fields[0] for row in rows.splitlines() if len(fields := row.split()) == 3
            and ':' in fields[1] and fields[1].replace(':', '_') == fields[2]
            and re.fullmatch('[a-f0-9]{64}', fields[0])]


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


def stop(full, stack, units, saved):
    if HOST in units:
        require_idle()
    elif not saved:
        raise RuntimeError('Orbis Host is unavailable. Check orbis status before stopping.')
    if full:
        saved = {'units': sorted(set(units) | set(saved.get('units', []))),
                 'apps': sorted(set(managed_apps()) | set(saved.get('apps', [])))}
        temp = STATE / 'resume.tmp'
        temp.write_text(json.dumps(saved))
        temp.replace(STATE / 'resume.json')
    if stack[CORE][1] == 'running':
        with phase('Suspending Orbis'):
            stop_containers([stack[CORE][0]])
    if full:
        with phase('Stopping managed apps and services'):
            targets = [stack[name][0] for name in (PROXY, QUEUE, DB) if stack[name][1] == 'running']
            stop_containers(saved['apps'])
            stop_containers(targets)
            if units:
                run('systemctl', 'stop', *units, timeout=180)
    print('Orbis shut down.' if full or saved else 'Orbis suspended.')


def start(stack, units, saved):
    missing = sorted((set(saved.get('units', [])) | {HOST}) - set(units))
    with phase('Starting Orbis services'):
        if missing:
            run('systemctl', 'start', *missing, timeout=180)
        deps = [stack[n][0] for n in (DB, QUEUE) if stack[n][1] != 'running']
        if deps:
            docker('start', *deps)
        wait_ready(stack[DB][0])
    if saved.get('apps'):
        with phase('Resuming managed apps'):
            docker('start', *saved['apps'], timeout=180)
    with phase('Connecting to the dashboard'):
        for name in (CORE, PROXY):
            if stack[name][1] != 'running':
                docker('start', stack[name][0])
        wait_ready(stack[CORE][0])
    (STATE / 'resume.json').unlink(missing_ok=True)
    print('Orbis is ready  ' + address())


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


def main(args):
    global root, context
    command, *rest = args or ['start']
    if command in ('help', '--help', '-h'):
        print(HELP)
        return 0
    if command in ('--version', '-v'):
        command = 'version'
    if command not in ('start', 'resume', 'shutdown', 'suspend', 'restart', 'version', 'status', 'doctor',
                       'url', 'logs', 'apps', 'app', 'update', 'backup', 'reset-password', 'recovery'):
        raise ValueError('Unknown command. Run orbis help.')
    if rest and command not in ('logs', 'app', 'update', 'backup') and args != ['recovery', 'enroll']:
        raise ValueError('Unexpected argument. Run orbis help.')
    if os.geteuid() != 0:
        os.execv('/usr/bin/sudo', ['sudo', '--', str(COMMAND), *args])
    os.environ['PATH'] = '/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bin'
    os.umask(0o077)
    env = Path('/etc/orbis/host-service.env')
    root = Path(setting(env, 'ORBIS_ROOT', ''))
    context = setting(env, 'ORBIS_DOCKER_CONTEXT', 'default')
    if not root.is_absolute():
        raise ValueError('Orbis Host is not configured.')
    if command == 'recovery':
        service = '/opt/orbis/host-service/orbis-host-service.py'
        action = ['--sentinel-enroll', str(root), context] if rest else ['--sentinel']
        return subprocess.call(['/usr/bin/python3', '-I', '-B', service, *action])
    if command == 'url':
        print(address())
        return 0
    if command == 'logs':
        return logs(rest)
    if command in ('apps', 'app', 'update', 'backup', 'reset-password'):
        if inventory()[CORE][1] != 'running':
            raise RuntimeError('Run orbis to start the dashboard first.')
        return app_command((['app'] if command in ('update', 'backup') else []) + args)
    if command in ('status', 'doctor', 'version'):
        stack, units = inventory(), active_units()
        info = host_info() if HOST in units else {}
        print('Orbis  ' + (info.get('currentTag') or setting(root / '.env', 'RUNTIPI_VERSION', 'offline')))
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
    STATE.mkdir(mode=0o700, exist_ok=True)
    if STATE.is_symlink() or STATE.stat().st_uid or STATE.stat().st_mode & 0o077:
        raise RuntimeError('The Orbis CLI state directory must be private to root.')
    with (STATE / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        stack, units = inventory(), active_units()
        path = STATE / 'resume.json'
        saved = json.loads(path.read_text()) if path.exists() else {}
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
        start(stack, units, saved)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(130)
    except BlockingIOError:
        sys.exit('Another Orbis command is running.')
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(f'Orbis failed — {error}')
