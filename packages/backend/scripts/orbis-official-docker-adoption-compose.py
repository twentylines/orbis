"""Hosted-only Web bind plus PostgreSQL named-volume adoption acceptance.

Uses the signed installed platform's own PostgreSQL immutable reference. All
adoption, update, backup and lifecycle operations use the common operator driver.
The original named volume and containers are retained, including on failure.
"""
from functools import partial
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
from urllib.parse import quote


CASE = 'docker-adoption-compose'
POSTGRES_PIN = re.compile(r'^(?:docker\.io/library/)?postgres@sha256:[a-f0-9]{64}$')
VOLUME = 'orbis-adoption-postgres-original'
PG_PATH = '/var/lib/postgresql/data'
PG_RUNTIME = '/run/postgresql'
PG_RUNTIME_MARKER = 'orbis-adoption-runtime-proof'


class ComposeAdapter:
    case = CASE

    def __init__(self, runtime, single, *, architecture):
        self.single = single
        self.original_db = self.managed_db = None
        self.original_web = None
        self.marker = None
        installed = single.inspect(runtime, 'runtipi-db')
        self.postgres = installed['reference']
        single.check(runtime, bool(POSTGRES_PIN.fullmatch(self.postgres)), 'postgres-installed-immutable-pin-required')
        info = json.loads(runtime.run(runtime.DOCKER + ['image', 'inspect', '--format',
                         '{"id":{{json .Id}},"digests":{{json .RepoDigests}},"os":{{json .Os}},"arch":{{json .Architecture}}}', self.postgres]))
        self.postgres_id = installed['image']
        single.check(runtime, info['id'] == self.postgres_id and info['os'] == 'linux'
                     and info['arch'] == architecture and architecture in ('amd64', 'arm64')
                     and self.postgres.removeprefix('docker.io/library/') in
                     {ref.removeprefix('docker.io/library/') for ref in info['digests']},
                     'postgres-platform-image-binding')
        self.postgres_arch = info['arch']

    def compose(self, version, image, marker):
        compose = self.single.fixture_compose(version, image, marker)
        compose['services']['web']['command'][0] += (
            "require('node:http').createServer((q,s)=>s.end(f.readFileSync('/ota-data/marker')))"
            ".listen(3000,'0.0.0.0');")
        # The image initializer clears PGHOST; retain its stock server/client socket defaults.
        compose['services']['database'] = {
            'image': self.postgres, 'command': ['postgres'], 'restart': 'no',
            'healthcheck': {'disable': True},
            'environment': {'POSTGRES_DB': 'adoption', 'POSTGRES_HOST_AUTH_METHOD': 'trust'},
            'volumes': ['${APP_DATA_DIR}/postgres:' + PG_PATH, '${APP_DATA_DIR}/postgres-runtime:' + PG_RUNTIME],
            'networks': [self.single.PRIVATE_NETWORK],
        }
        return compose

    def package(self, helper, directory, app, version, image, marker):
        location = directory / 'apps' / app
        location.mkdir(parents=True, exist_ok=True)
        compose = self.compose(version, image, marker)
        for name, body in (('config.json', helper.package_info(app, version)), ('docker-compose.yml', compose)):
            (location / name).write_text(json.dumps(body, sort_keys=True) + '\n')
        return compose

    def original_compose(self, runtime, compose, work):
        self.single.check(runtime, not runtime.run(runtime.DOCKER + ['volume', 'ls', '-q', '--filter', 'name=' + VOLUME]),
                          'original-postgres-volume-preexists')
        self.original_runtime = work / 'original-postgres-runtime'
        # This controller image was verified above; use its vendor account, never a host UID/GID.
        identity = [runtime.run(runtime.DOCKER + ['exec', 'runtipi-db', 'id', option, 'postgres'],
                                code='docker-adoption-postgres-vendor-identity-unavailable') for option in ('-u', '-g')]
        self.single.check(runtime, all(re.fullmatch(r'[1-9][0-9]{0,9}', value) and int(value) < 2**32 - 1
                                       for value in identity), 'postgres-vendor-identity-refused')
        self.original_runtime.mkdir(mode=0o755)
        # Stock chown postgres changes only UID. Pre-own this new empty leaf in both dimensions.
        self.postgres_owner = tuple(map(int, identity))
        os.chown(self.original_runtime, *self.postgres_owner, follow_symlinks=False)
        identity = self.original_runtime.lstat()
        self.original_runtime_identity = (identity.st_dev, identity.st_ino)
        compose['services']['database']['volumes'] = ['pgdata:' + PG_PATH, f'{self.original_runtime}:{PG_RUNTIME}']
        compose['volumes'] = {'pgdata': {'name': VOLUME, 'driver': 'local',
                                       'labels': {'io.orbis.qa.signed-adoption': 'compose'}}}

    def prepare_stopped_source(self, runtime, marker):
        # The stock entrypoint sets 03775 and clean shutdown removes its socket.
        # Give this fixture-only bind ordinary, nonempty storage for adoption.
        directory = os.open(self.original_runtime, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            current = os.fstat(directory)
            self.single.check(runtime, (current.st_dev, current.st_ino) == self.original_runtime_identity
                              and (current.st_uid, current.st_gid) == self.postgres_owner
                              and stat.S_IMODE(current.st_mode) == 0o3775 and not os.listdir(directory)
                              and re.fullmatch(r'[a-f0-9]{32}', marker),
                              'postgres-stopped-runtime-storage-refused')
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
            with os.fdopen(os.open(PG_RUNTIME_MARKER, flags, 0o640, dir_fd=directory), 'wb') as proof:
                proof.write(marker.encode('ascii'))
                proof.flush()
                os.fchown(proof.fileno(), *self.postgres_owner)
                os.fchmod(proof.fileno(), 0o640)
                os.fsync(proof.fileno())
            os.fchmod(directory, 0o775)
            os.fsync(directory)
        finally:
            os.close(directory)

    def sql(self, runtime, database, sql):
        return runtime.run(runtime.DOCKER + ['exec', database, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
                                            '-U', 'postgres', '-d', 'adoption', '-c', sql], timeout=30)

    def ready(self, runtime, database):
        deadline = time.monotonic() + 75
        while time.monotonic() < deadline:
            # Only readiness is retryable; SQL assertions and mutations never are.
            try:
                # Ignore the entrypoint's temporary init server; wait for its final exec.
                runtime.run(runtime.DOCKER + ['exec', database, 'sh', '-c',
                                              'test "$(cat /proc/1/comm)" = postgres'], timeout=5)
                runtime.run(runtime.DOCKER + ['exec', database, 'pg_isready', '-U', 'postgres', '-d', 'adoption'], timeout=5)
                return
            except runtime.Refused:
                time.sleep(0.5)
        raise runtime.Refused('docker-adoption-postgres-readiness-timeout')

    def rows(self, runtime, database, expected):
        self.ready(runtime, database)
        observed = self.sql(runtime, database, "SELECT key || ':' || value FROM adoption_probe ORDER BY key;")
        self.single.check(runtime, observed.splitlines() == sorted(f'{key}:{value}' for key, value in expected.items()),
                          'postgres-row-readback')

    def seed(self, runtime, command, web, data, marker):
        self.original_web, self.marker = web, marker
        self.original_db = runtime.run(command + ['ps', '-q', '--no-trunc', 'database'])
        self.single.check(runtime, bool(self.single.IDENTITY.fullmatch(self.original_db)) and self.original_db != web,
                          'original-postgres-container-identity')
        self.ready(runtime, self.original_db)
        self.sql(runtime, self.original_db, "CREATE TABLE adoption_probe (key text PRIMARY KEY, value text NOT NULL);")
        # marker is generated hex by the common driver, never operator text.
        self.single.check(runtime, bool(re.fullmatch(r'[a-f0-9]{32}', marker)), 'postgres-marker-format')
        self.sql(runtime, self.original_db, f"INSERT INTO adoption_probe VALUES ('original','{marker}');")
        self.rows(runtime, self.original_db, {'original': marker})
        self.pg_owner = self.ownership(runtime, self.original_db)

    def web_marker(self, runtime, web, marker):
        probe = ("fetch('http://127.0.0.1:3000',{signal:AbortSignal.timeout(3000)})"
                 ".then(r=>{if(!r.ok)throw Error();return r.text()})"
                 f".then(t=>{{if(t!=={json.dumps(marker)})process.exit(1)}}).catch(()=>process.exit(1))")
        runtime.run(runtime.DOCKER + ['exec', web, 'node', '-e', probe], timeout=5)

    def ownership(self, runtime, database):
        result = runtime.run(runtime.DOCKER + ['exec', database, 'stat', '-c', '%u:%g:%a', PG_PATH, PG_PATH + '/PG_VERSION', PG_RUNTIME])
        rows = result.splitlines()
        self.single.check(runtime, len(rows) == 3 and all(re.fullmatch(r'[0-9]+:[0-9]+:[0-7]{3,4}', row)
                          for row in result.splitlines()), 'postgres-ownership-readback')
        data_owner, runtime_owner = rows[0].split(':'), rows[2].split(':')
        matches = {'postgresRuntimeUidMatchesData': runtime_owner[0] == data_owner[0],
                   'postgresRuntimeGidMatchesData': runtime_owner[1] == data_owner[1],
                   'postgresRuntimeModeMatchesStock': runtime_owner[2] == '3775'}
        if not all(matches.values()):
            raise runtime.Refused('docker-adoption-postgres-runtime-ownership', **matches)
        return result

    def original_readback(self, runtime, web, data, marker, *, running):
        single = self.single
        check = partial(single.check, runtime)
        observed = single.inspect(runtime, web)
        db = single.inspect(runtime, self.original_db)
        check(observed['id'] == web == self.original_web and db['id'] == self.original_db
              and observed['state']['Running'] is running and db['state']['Running'] is running
              and observed['restart'] in ('', 'no') and db['restart'] in ('', 'no'), 'compose-original-identity-state')
        check(db['image'] == self.postgres_id and db['reference'] == self.postgres, 'original-postgres-image-changed')
        check(len(observed['mounts']) == 1 and len(db['mounts']) == 2, 'compose-original-mount-count')
        web_mount = observed['mounts'][0]
        db_mounts = {mount['Destination']: mount for mount in db['mounts']}
        check(set(db_mounts) == {PG_PATH, PG_RUNTIME}, 'compose-original-postgres-mount-targets')
        db_mount, runtime_mount = db_mounts[PG_PATH], db_mounts[PG_RUNTIME]
        check(web_mount['Type'] == 'bind' and web_mount['Source'] == str(data)
              and web_mount['Destination'] == '/ota-data' and web_mount['RW'] is True,
              'compose-original-web-mount-changed')
        check(db_mount['Type'] == 'volume' and db_mount['Name'] == VOLUME
              and db_mount['Destination'] == PG_PATH and db_mount['RW'] is True, 'original-postgres-volume-changed')
        check(runtime_mount['Type'] == 'bind' and runtime_mount['Source'] == str(self.original_runtime)
              and runtime_mount['RW'] is True, 'original-postgres-runtime-bind-changed')
        volume, = json.loads(runtime.run(runtime.DOCKER + ['volume', 'inspect', VOLUME]))
        check(volume['Name'] == VOLUME and volume['Driver'] == 'local' and volume['Scope'] == 'local'
              and not volume.get('Options') and volume['Mountpoint'] == db_mount['Source'], 'original-postgres-volume-binding')
        check(len(observed['networks']) == 1 and set(observed['networks']) == set(db['networks']), 'compose-original-network-membership')
        network, = observed['networks']
        actual, = json.loads(runtime.run(runtime.DOCKER + ['network', 'inspect', network]))
        originals = {web, self.original_db}
        check(actual['Driver'] == 'bridge' and actual['Scope'] == 'local' and actual['Internal'] is True
              and set(actual['Containers']) <= originals and (not running or set(actual['Containers']) == originals),
              'compose-original-private-bridge')
        check((data / 'marker').read_bytes() == marker.encode() and not (data / 'target-only').exists(),
              'compose-original-web-data-changed')
        marker_stat = (data / 'marker').lstat()
        check(marker_stat.st_uid == 0 and marker_stat.st_gid == os.getegid()
              and single.stat.S_IMODE(marker_stat.st_mode) == 0o640, 'compose-original-web-ownership-changed')
        if running:
            self.web_marker(runtime, web, marker)
            self.rows(runtime, self.original_db, {'original': marker})
            check(self.ownership(runtime, self.original_db) == self.pg_owner, 'original-postgres-ownership-changed')
        else:
            check(observed['state']['ExitCode'] == db['state']['ExitCode'] == 0, 'compose-original-clean-exit')
        return observed

    def review_storage(self, review):
        mounts = review.get('storage', [])
        wanted = {('web', self.original_web, 'bind', '/ota-data'), ('database', self.original_db, 'volume', PG_PATH),
                  ('database', self.original_db, 'bind', PG_RUNTIME)}
        actual = {(row.get('service'), row.get('sourceId'), row.get('sourceType'), row.get('containerPath')) for row in mounts}
        return len(mounts) == 3 and actual == wanted and next(
            row for row in mounts if row.get('sourceType') == 'volume').get('sourceName') == VOLUME

    def service(self, runtime, name):
        identifiers = runtime.run(runtime.DOCKER + ['ps', '-aq', '--no-trunc', '--filter',
            'label=runtipi.appurn=' + self.single.URN, '--filter', 'label=com.docker.compose.service=' + name])
        self.single.check(runtime, bool(self.single.IDENTITY.fullmatch(identifiers)), 'managed-' + name + '-identity')
        return identifiers

    def deployment(self, runtime, helper, cookie, version, latest, image, marker):
        single = self.single
        selected, _ = runtime.http('GET', '/api/apps/' + quote(single.URN, safe=''), cookie=cookie)
        single.check(runtime, selected['app']['version'] == version and selected['app']['status'] == 'running'
                     and selected['info']['version'] == f'{version}.0.0' and selected['metadata']['latestVersion'] == latest,
                     'compose-managed-version-state')
        web, self.managed_db = (self.service(runtime, name) for name in ('web', 'database'))
        active = runtime.run(runtime.DOCKER + ['ps', '-q', '--no-trunc', '--filter', 'label=runtipi.appurn=' + single.URN])
        single.check(runtime, set(active.splitlines()) == {web, self.managed_db}, 'compose-managed-complete-membership')
        web_info, db_info = single.inspect(runtime, web), single.inspect(runtime, self.managed_db)
        expected = json.loads(runtime.run(runtime.DOCKER + ['image', 'inspect', '--format',
                                  '{"id":{{json .Id}},"digests":{{json .RepoDigests}}}', image]))
        single.check(runtime, image in expected['digests'] and web_info['image'] == expected['id']
                     and db_info['image'] == self.postgres_id and web_info['state']['Running'] is True
                     and db_info['state']['Running'] is True, 'compose-managed-image-running')
        app, store = single.URN.split(':')
        expected_data = str(runtime.ROOT / 'app-data' / store / app)
        for info, expected in ((web_info, {'/ota-data': 'data'}), (db_info, {PG_PATH: 'postgres', PG_RUNTIME: 'postgres-runtime'})):
            mounts = {mount['Destination']: mount for mount in info['mounts']}
            single.check(runtime, len(info['mounts']) == len(expected) and set(mounts) == set(expected), 'compose-managed-mount-count')
            for destination, relative in expected.items():
                mount = mounts[destination]
                single.check(runtime, mount['Type'] == 'bind' and mount['Source'] == expected_data + '/' + relative
                             and mount['RW'] is True, 'compose-managed-distinct-bind')
        label = runtime.run(runtime.DOCKER + ['inspect', '--format', '{{index .Config.Labels "io.orbis.cli-update-revision"}}', web])
        single.check(runtime, label == str(version) and runtime.run(runtime.DOCKER + ['exec', web, 'cat', '/ota-data/marker']) == marker,
                     'compose-managed-marker-or-revision')
        self.web_marker(runtime, web, marker)
        self.single.check(runtime, runtime.run(runtime.DOCKER + ['exec', self.managed_db, 'cat',
                           PG_RUNTIME + '/' + PG_RUNTIME_MARKER]) == marker, 'managed-postgres-runtime-marker-changed')
        self.rows(runtime, self.managed_db, {'original': marker} if not hasattr(self, 'extra') else {'original': marker, 'target-only': self.extra})
        single.check(runtime, self.ownership(runtime, self.managed_db) == self.pg_owner, 'managed-postgres-ownership-changed')
        return web

    def target_sql(self, runtime, extra, *, write=False):
        if write:
            self.single.check(runtime, bool(re.fullmatch(r'[a-f0-9]{32}', extra)), 'postgres-extra-format')
            self.sql(runtime, self.managed_db, f"INSERT INTO adoption_probe VALUES ('target-only','{extra}');")
            self.extra = extra
        self.rows(runtime, self.managed_db, {'original': self.marker, 'target-only': extra})

    def managed_stopped(self, runtime):
        self.single.managed_stopped(runtime)

    def retained_resources(self):
        return {'originalDatabaseId': self.original_db, 'managedDatabaseId': self.managed_db,
                'originalVolume': VOLUME, 'postgresImage': self.postgres, 'postgresPlatform': self.postgres_arch,
                'postgresRuntimeStorage': 'separate-original-bind-to-managed-owned-bind'}

    def evidence(self):
        return {**self.retained_resources(),
                'composePostgresAdoptionVerified': True, 'originalSqlRetained': True, 'targetSqlSurvivedUpdateRestart': True,
                'postgresRuntimeFixtureMarkerCopied': True}


def run(runtime, helper, cookie, source, target, environment):
    # Scope and signed checks run before inspecting the installed PostgreSQL image.
    single = runtime.load('orbis-official-docker-adoption', Path(__file__).parent)
    single.check(runtime, environment.get('DRAFT_UPGRADE_CASE') == CASE and environment.get('DRAFT_STAGED_TARGET') == 'true'
                 and environment.get('GITHUB_REF') == 'refs/heads/main' and environment.get('GITHUB_ACTIONS') == 'true'
                 and environment.get('RUNNER_ENVIRONMENT') == 'github-hosted' and os.geteuid() == 0
                 and sys.platform == 'linux' and environment.get('GITHUB_REPOSITORY') == 'twentylines/orbis'
                 and target[1] == (environment.get('DRAFT_RELEASE_COMMIT') or environment.get('GITHUB_SHA')),
                 'compose-hosted-signed-scope-required')
    runtime.check_host(target)
    runtime.build(cookie, target)
    return single.run(runtime, helper, cookie, source, target, environment,
                      adapter=ComposeAdapter(runtime, single, architecture=environment.get('DRAFT_ARCHITECTURE')))
