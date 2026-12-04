"""Verify file and PostgreSQL data restoration through an installed Orbis."""

from http.client import HTTPConnection, HTTPException
import json
import re
import secrets
from subprocess import TimeoutExpired
import time
from typing import NamedTuple
from urllib.parse import quote
import uuid


ACCEPTED = (200, 201, 202)
ARCHIVE_LIMIT = 32 * 1024 * 1024
FIXTURE_LABEL = 'io.orbis.app-restore-fixture'
HTTP_APP = """
const fs = require('node:fs');
require('node:http').createServer((_request, reply) => {
  let marker = 'empty';
  try {
    marker = fs.readFileSync('/proof/marker', 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      reply.writeHead(500).end();
      return;
    }
  }
  reply.end(marker);
}).listen(3000, '127.0.0.1');
"""


def wait_task(runtime, cookie, received, urn, actions):
    operation = received.get('requestId') if isinstance(received, dict) else None
    try:
        valid = isinstance(operation, str) and str(uuid.UUID(operation)) == operation
    except ValueError:
        valid = False
    runtime.require(valid, 'app-restore-task-identifier-refused')
    deadline = time.monotonic() + 150
    while time.monotonic() < deadline:
        tasks, _ = runtime.http('GET', '/api/tasks', cookie=cookie)
        selected = [item for item in tasks['tasks'] if item['id'] == operation]
        if selected:
            runtime.require(len(selected) == 1, 'app-restore-task-binding-refused')
            task, = selected
            runtime.require(task['appUrn'] == urn and task['action'] in actions, 'app-restore-task-binding-refused')
            status = task['status']
            if status == 'succeeded':
                return
            if status not in ('queued', 'running'):
                raise runtime.Refused('app-restore-task-failed', appRestoreAction=task['action'])
        time.sleep(0.5)
    raise runtime.Refused('app-restore-task-timed-out')


def create_app(runtime, cookie, pin, token, urn, lifecycle):
    postgres = runtime.run(runtime.DOCKER + ['inspect', '--format', '{{.Config.Image}}', 'runtipi-db'])
    runtime.require(re.fullmatch(r'(?:docker\.io/library/)?postgres@sha256:[a-f0-9]{64}', postgres),
                    'app-restore-postgres-pin-refused')
    labels = {FIXTURE_LABEL: token}
    isolated = {'labels': labels, 'network_mode': 'none', 'restart': 'no', 'healthcheck': {'disable': True}}
    config = {
        'x-runtipi': {'schema_version': 2},
        'services': {
            'web': {**isolated, 'image': f'{runtime.IMAGE}@{pin[2]}', 'entrypoint': ['node', '-e'],
                    'command': [HTTP_APP], 'volumes': ['${APP_DATA_DIR}/web:/proof'],
                    'x-runtipi': {'is_main': True, 'internal_port': 3000}},
            'database': {**isolated, 'image': postgres, 'command': ['postgres', '-c', "listen_addresses="],
                         'environment': {'POSTGRES_DB': 'qualification', 'POSTGRES_PASSWORD': secrets.token_urlsafe(32)},
                         'volumes': ['${APP_DATA_DIR}/database:/var/lib/postgresql/data']},
        },
    }
    name = urn.split(':')[0]
    created, _ = runtime.http('POST', '/api/custom-apps', cookie=cookie, body={'name': name, 'config': config}, expect=(201,))
    runtime.require(created.get('appUrn') == urn, 'app-restore-fixture-registration-refused')
    installed, _ = runtime.http('POST', lifecycle + '/install', cookie=cookie, expect=ACCEPTED,
                                body={'skipPull': True, 'openPort': False, 'exposed': False, 'exposedLocal': False, 'maxBackups': 2})
    wait_task(runtime, cookie, installed, urn, ('install', 'start'))


def fixture_containers(runtime, urn, token):
    containers = []
    for service in ('web', 'database'):
        output = runtime.run(runtime.DOCKER + [
            'ps', '-q', '--no-trunc', '--filter', f'label={FIXTURE_LABEL}={token}',
            '--filter', f'label=runtipi.appurn={urn}',
            '--filter', f'label=com.docker.compose.service={service}',
        ])
        if not output:
            return None
        runtime.require(re.fullmatch(r'[0-9a-f]{64}', output), 'app-restore-container-ownership-refused')
        containers.append(output)
    return tuple(containers)


def sql(runtime, container, statement):
    return runtime.run(runtime.DOCKER + ['exec', '--user', 'postgres', container, 'psql', '-XqAt', '-w',
                                        '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'qualification', '-c', statement],
                       timeout=8, code='app-restore-database-unready')


def wait_contents(runtime, urn, token, expected):
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        containers = fixture_containers(runtime, urn, token)
        if containers is not None:
            web, database = containers
            try:
                runtime.require(runtime.run(runtime.DOCKER + ['exec', database, 'cat', '/proc/1/comm']) == 'postgres',
                                'app-restore-database-starting')
                marker = runtime.run(runtime.DOCKER + ['exec', web, 'node', '-e',
                    "fetch('http://127.0.0.1:3000').then(async r=>{if(!r.ok)process.exit(1);console.log(await r.text())})"],
                    timeout=8, code='app-restore-web-unready')
                exists = sql(runtime, database, "SELECT to_regclass('public.restore_fixture') IS NOT NULL")
                row = sql(runtime, database, 'SELECT marker FROM public.restore_fixture') if exists == 't' else 'empty'
                if marker == row == expected:
                    return containers
            except (runtime.Refused, TimeoutExpired):
                pass
        time.sleep(0.5)
    raise runtime.Refused('app-restore-contents-not-verified')


def transfer(runtime, method, route, cookie, *, payload=None, content_type=None):
    connection = HTTPConnection('127.0.0.1', runtime.PORT, timeout=45)
    headers = {'Origin': f'http://127.0.0.1:{runtime.PORT}', **runtime.dashboard_session_headers(cookie)}
    if content_type:
        headers['Content-Type'] = content_type
    try:
        connection.request(method, route, body=payload, headers=headers)
        response = connection.getresponse()
        content = response.read(ARCHIVE_LIMIT + 1 if method == 'GET' else 65537)
        if method == 'GET':
            mime = (response.getheader('Content-Type') or '').partition(';')[0]
            if (response.status != 200 or mime != 'application/gzip'
                    or not 0 < len(content) <= ARCHIVE_LIMIT or not content.startswith(b'\x1f\x8b')):
                raise runtime.Refused('app-backup-download-refused', appRestoreHttpStatus=response.status)
            return content
        if response.status != 201 or len(content) > 65536 or json.loads(content) != {'success': True}:
            raise runtime.Refused('app-backup-upload-refused', appRestoreHttpStatus=response.status)
    except (OSError, HTTPException, json.JSONDecodeError, UnicodeError):
        raise runtime.Refused('app-backup-transfer-failed') from None
    finally:
        connection.close()


class AppBackup(NamedTuple):
    urn: str
    token: str
    marker: str
    container_ids: tuple[str, str]
    filename: str
    archive: bytes


def verify_mounts(runtime, root, urn, containers):
    app, _, store = urn.partition(':')
    data = root / 'app-data' / store / app
    for container, folder, destination in zip(containers, ('web', 'database'), ('/proof', '/var/lib/postgresql/data')):
        mounts = json.loads(runtime.run(runtime.DOCKER + ['inspect', '--format', '{{json .Mounts}}', container]))
        selected = [mount for mount in mounts if mount['Destination'] == destination]
        runtime.require(len(selected) == 1 and selected[0]['Type'] == 'bind' and selected[0]['RW'] is True
                        and selected[0]['Source'] == str(data / folder), 'app-restore-data-mount-refused')


def capture(runtime, cookie, pin, result):
    token = secrets.token_hex(12)
    urn = 'orbis-restore-fixture-' + token[:12] + ':_user'
    quoted = quote(urn, safe='')
    backups = '/api/backups/' + quoted
    lifecycle = '/api/app-lifecycle/' + quoted

    result['phase'] = 'installed-restore-fresh-fixture'
    create_app(runtime, cookie, pin, token, urn, lifecycle)
    web, database = wait_contents(runtime, urn, token, 'empty')
    verify_mounts(runtime, runtime.ROOT, urn, (web, database))
    marker = secrets.token_hex(12)
    runtime.run(runtime.DOCKER + ['exec', web, 'node', '-e',
                "require('node:fs').writeFileSync('/proof/marker',process.argv[1])", marker],
                code='app-restore-initial-file-refused')
    sql(runtime, database, 'CREATE TABLE public.restore_fixture (marker text NOT NULL); '
        f"INSERT INTO public.restore_fixture VALUES ('{marker}')")
    wait_contents(runtime, urn, token, marker)

    result['phase'] = 'installed-restore-archive'
    initial, _ = runtime.http('GET', backups, cookie=cookie)
    runtime.require(initial['total'] == 0, 'app-restore-nonempty-initial-inventory')
    requested, _ = runtime.http('POST', backups + '/backup', cookie=cookie, expect=ACCEPTED)
    wait_task(runtime, cookie, requested, urn, ('backup',))
    source_ids = wait_contents(runtime, urn, token, marker)
    listed, _ = runtime.http('GET', backups, cookie=cookie)
    runtime.require(listed['total'] == 1 and len(listed['data']) == 1, 'app-restore-archive-inventory-refused')
    saved = listed['data'][0]
    filename = saved['id']
    runtime.require(isinstance(filename, str) and re.fullmatch(r'[a-zA-Z0-9_.-]{1,170}\.tar\.gz', filename),
                    'app-restore-archive-name-refused')
    download = backups + '/' + quote(filename, safe='') + '/download'
    archive = transfer(runtime, 'GET', download, cookie)
    runtime.require(len(archive) == saved['size'], 'app-restore-archive-size-mismatch')
    return AppBackup(urn, token, marker, source_ids, filename, archive)


def restore(runtime, cookie, pin, saved, result):
    quoted = quote(saved.urn, safe='')
    backups = '/api/backups/' + quoted
    lifecycle = '/api/app-lifecycle/' + quoted

    result['phase'] = 'clean-host-restore-empty-app'
    create_app(runtime, cookie, pin, saved.token, saved.urn, lifecycle)
    clean_ids = wait_contents(runtime, saved.urn, saved.token, 'empty')
    runtime.require(set(saved.container_ids).isdisjoint(clean_ids), 'app-restore-generation-was-not-replaced')
    verify_mounts(runtime, runtime.ROOT, saved.urn, clean_ids)
    cleared, _ = runtime.http('GET', backups, cookie=cookie)
    runtime.require(cleared['total'] == 0, 'app-restore-clean-inventory-refused')

    result['phase'] = 'installed-restore-import-and-apply'
    boundary = 'orbis-restore-fixture-' + secrets.token_hex(16)
    prefix = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{saved.filename}"\r\n'
              'Content-Type: application/gzip\r\n\r\n').encode()
    transfer(runtime, 'POST', backups + '/upload', cookie,
             payload=prefix + saved.archive + f'\r\n--{boundary}--\r\n'.encode(),
             content_type='multipart/form-data; boundary=' + boundary)
    download = backups + '/' + quote(saved.filename, safe='') + '/download'
    runtime.require(transfer(runtime, 'GET', download, cookie) == saved.archive, 'app-restore-archive-changed-after-upload')
    restored, _ = runtime.http('POST', backups + '/restore', cookie=cookie,
                               body={'filename': saved.filename}, expect=ACCEPTED)
    wait_task(runtime, cookie, restored, saved.urn, ('restore',))
    restored_ids = wait_contents(runtime, saved.urn, saved.token, saved.marker)
    verify_mounts(runtime, runtime.ROOT, saved.urn, restored_ids)
    result['installedAppDataRestore'] = {'freshGeneration': True, 'archiveRoundTrip': True, 'httpAppData': True,
                                       'postgresRow': True, 'archiveBytes': len(saved.archive), 'freshInstallation': True}
