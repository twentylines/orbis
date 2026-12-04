"""Verify a regular single-container Docker adoption with the signed installed product."""
from functools import partial
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import time
from urllib.parse import quote

APP = 'orbis-adoption-probe'
URN = APP + ':orbis-qa'
PRIVATE_NETWORK = URN.replace(':', '_') + '_network'
FORM = {'openPort': False, 'exposed': False, 'exposedLocal': False, 'maxBackups': 2}
PIN = re.compile(r'^ghcr\.io/twentylines/orbis@sha256:[a-f0-9]{64}$')
IDENTITY = re.compile(r'^[a-f0-9]{64}$')


def check(runtime, value, reason):
    runtime.require(value, 'docker-adoption-' + reason)


def pins(runtime, source, target):
    refs = tuple(f'{runtime.IMAGE}@{pin[2]}' for pin in (source, target))
    check(runtime, all(PIN.fullmatch(ref) for ref in refs) and refs[0] != refs[1], 'immutable-distinct-images-required')
    check(runtime, all(re.fullmatch(r'[a-f0-9]{40}', pin[1]) for pin in (source, target)), 'source-commits-required')
    return refs


def program(marker):
    # Both revisions only read the original marker. Nothing silently reseeds it.
    return ("const f=require('node:fs');"
            f"if(f.readFileSync('/ota-data/marker','utf8')!=={json.dumps(marker)})process.exit(1);"
            "setInterval(()=>{},1000);process.on('SIGTERM',()=>process.exit(0));")


def fixture_compose(version, image, marker):
    return {'x-runtipi': {'schema_version': 2}, 'services': {'web': {
        'image': image, 'entrypoint': ['node', '-e'], 'command': [program(marker)],
        'restart': 'no', 'healthcheck': {'disable': True},
        'volumes': ['${APP_DATA_DIR}/data:/ota-data'],
        'networks': [PRIVATE_NETWORK],
        'labels': {'io.orbis.cli-update-revision': str(version)},
        'x-runtipi': {'is_main': True, 'internal_port': 3000},
    }}, 'networks': {PRIVATE_NETWORK: {'driver': 'bridge', 'internal': True}}}


def package(helper, directory, app, version, image, marker):
    location = directory / 'apps' / app
    location.mkdir(parents=True, exist_ok=True)
    compose = fixture_compose(version, image, marker)
    for name, body in (('config.json', helper.package_info(app, version)), ('docker-compose.yml', compose)):
        (location / name).write_text(json.dumps(body, sort_keys=True) + '\n')
    return compose


def inspect(runtime, identifier):
    # Never return the controller's environment or authentication material.
    fmt = ('{"id":{{json .Id}},"image":{{json .Image}},"reference":{{json .Config.Image}},'
           '"state":{{json .State}},"mounts":{{json .Mounts}},"restart":{{json .HostConfig.RestartPolicy.Name}},'
           '"networks":{{json .NetworkSettings.Networks}}}')
    return json.loads(runtime.run(runtime.DOCKER + ['inspect', '--format', fmt, identifier]))


def action(runtime, helper, cookie, verb, action_name, *, body=None):
    response, _ = runtime.http(verb, '/api/app-lifecycle/' + quote(URN, safe='') + '/' + action_name,
                               body=body, cookie=cookie, expect=(200, 201, 202))
    helper.one_task(runtime, cookie, response['requestId'], action_name, URN)
    return response['requestId']


def discover(runtime, cookie, container, *, count=1):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        result, _ = runtime.http('GET', '/api/docker-apps', cookie=cookie)
        matches = [app for app in result['apps'] if any(row['id'] == container for row in app['containers'])]
        if matches:
            check(runtime, len(matches) == 1 and len(matches[0]['containers']) == count
                  and matches[0]['source'] == 'docker' and IDENTITY.fullmatch(matches[0]['id']), 'source-discovery-binding')
            return matches[0]['id']
        time.sleep(0.5)
    raise runtime.Refused('docker-adoption-source-not-discovered')


def source_readback(runtime, identifier, data, marker, *, running):
    observed = inspect(runtime, identifier)
    check(runtime, observed['id'] == identifier and observed['state']['Running'] is running
          and observed['restart'] in ('', 'no'), 'original-identity-state')
    check(runtime, len(observed['mounts']) == 1 and observed['mounts'][0]['Type'] == 'bind'
          and observed['mounts'][0]['Source'] == str(data) and observed['mounts'][0]['Destination'] == '/ota-data',
          'original-mount-changed')
    check(runtime, (data / 'marker').read_bytes() == marker.encode()
          and not (data / 'target-only').exists()
          and (data / 'marker').lstat().st_uid == 0 and (data / 'marker').lstat().st_gid == os.getegid()
          and stat.S_IMODE((data / 'marker').lstat().st_mode) == 0o640, 'original-data-or-ownership-changed')
    check(runtime, len(observed['networks']) == 1, 'original-private-network-required')
    network, = observed['networks']
    actual, = json.loads(runtime.run(runtime.DOCKER + ['network', 'inspect', network]))
    check(runtime, actual['Driver'] == 'bridge' and actual['Scope'] == 'local'
          and actual['Internal'] is True and set(actual['Containers']) <= {identifier}
          and (not running or set(actual['Containers']) == {identifier}), 'original-private-bridge-changed')
    return observed


def managed_stopped(runtime):
    # Regular Stop uses Compose down and may remove every former container ID.
    # Independently check both ownership selectors before returning to the original.
    for label in ('runtipi.appurn=' + URN, 'com.docker.compose.project=' + URN.replace(':', '_')):
        active = runtime.run(runtime.DOCKER + ['ps', '-q', '--no-trunc', '--filter', 'label=' + label],
                             code='docker-adoption-managed-stop-inventory-refused')
        check(runtime, not active, 'managed-still-running-on-return')


def layer_readback(runtime, original, adapter=None):
    # Only fixed service/scope/kind counts escape; never Docker diff paths or contents.
    services = {'web': original}
    if adapter:
        services['database'] = adapter.original_db
    result = {}
    for service, identifier in services.items():
        try:
            if not isinstance(identifier, str) or not IDENTITY.fullmatch(identifier):
                raise ValueError()
            output = runtime.run(runtime.DOCKER + ['diff', identifier], timeout=10,
                                 code='docker-adoption-layer-inventory-refused')
            lines = output.splitlines()
            if len(lines) > 256:
                result[service] = {'readback': 'too-many-changes'}
                continue
            counts = {}
            for line in lines:
                pieces = line.split(None, 1)
                kind = {'A': 'added', 'C': 'changed', 'D': 'deleted'}.get(pieces[0] if pieces else '', 'unclassified')
                location = pieces[1] if len(pieces) == 2 else ''
                if location in ('/run/postgresql', '/var/run/postgresql'):
                    scope = 'postgres-runtime-directory'
                elif location.startswith(('/run/postgresql/', '/var/run/postgresql/')):
                    scope = 'postgres-runtime-child'
                elif location in ('/ota-data', '/var/lib/postgresql/data'):
                    scope = 'data-mountpoint'
                else:
                    scope = 'other-layer-path'
                key = scope + ':' + kind
                counts[key] = counts.get(key, 0) + 1
            result[service] = {'readback': 'available', 'counts': counts}
        except (runtime.Refused, OSError, ValueError, TypeError, subprocess.SubprocessError):
            result[service] = {'readback': 'unavailable'}
    return result


def target_only(runtime, identifier, value, *, write=False):
    code = "const f=require('node:fs');"
    if write:
        code += f"f.writeFileSync('/ota-data/target-only',{json.dumps(value)},{{flag:'wx'}});"
    code += f"if(f.readFileSync('/ota-data/target-only','utf8')!=={json.dumps(value)})process.exit(1);"
    runtime.run(runtime.DOCKER + ['exec', identifier, 'node', '-e', code])


def run(runtime, helper, cookie, source, target, environment, *, adapter=None):
    check(runtime, sys.platform == 'linux' and os.geteuid() == 0
          and environment.get('GITHUB_ACTIONS') == 'true'
          and environment.get('RUNNER_ENVIRONMENT') == 'github-hosted'
          and environment.get('GITHUB_REPOSITORY') == 'twentylines/orbis'
          and environment.get('GITHUB_REF') == 'refs/heads/main'
          and environment.get('DRAFT_UPGRADE_CASE') == (adapter.case if adapter else 'docker-adoption-single')
          and environment.get('DRAFT_STAGED_TARGET') == 'true', 'hosted-explicit-case-required')
    check(runtime, helper.STORE == 'orbis-qa' and helper.STORE_URL == 'http://orbis-qa-git:9418/orbis-qa.git', 'baseline-helper-required')
    source_image, target_image = pins(runtime, source, target)
    check(runtime, target[1] == (environment.get('DRAFT_RELEASE_COMMIT') or environment.get('GITHUB_SHA')),
          'exact-signed-commit-required')
    runtime.check_host(target)
    runtime.build(cookie, target)
    controller = inspect(runtime, 'runtipi')
    check(runtime, controller['reference'] == target_image
          and not any(m['Destination'] == '/app' or m['Destination'].startswith('/app/')
                      or '/app'.startswith(m['Destination'].rstrip('/') + '/') for m in controller['mounts']),
          'signed-controller-overlay-or-reference')
    work = runtime.WORK / (adapter.case if adapter else 'docker-adoption-single')
    work.mkdir(mode=0o700)
    marker, extra = secrets.token_hex(16), secrets.token_hex(16)
    data = work / 'original-data'
    data.mkdir(mode=0o700)
    (data / 'marker').write_text(marker)
    os.chmod(data / 'marker', 0o640)
    evidence = {'schema': 'orbis.private-signed-docker-adoption.v1', 'passed': False,
                'scope': adapter.case if adapter else 'single-container-bind', 'sourceImage': source_image, 'targetImage': target_image,
                'targetCommit': target[1], 'phase': 'original-setup', 'tasks': [],
                'resourceLifecycle': 'Retain original, managed app, data and catalogue evidence for review; no automatic app cleanup.'}
    def save():
        (work / 'receipt.private.json').write_text(json.dumps(evidence, sort_keys=True, indent=2) + '\n')
    try:
        check(runtime, not runtime.run(runtime.DOCKER + ['ps', '-aq', '--filter',
                  'label=com.docker.compose.project=orbis-adoption-original'])
              and not runtime.run(runtime.DOCKER + ['network', 'ls', '-q', '--filter',
                  'label=com.docker.compose.project=orbis-adoption-original']), 'original-resource-preexists')
        runtime.run(runtime.DOCKER + ['pull', source_image], timeout=300)
        compose = adapter.compose(1, source_image, marker) if adapter else fixture_compose(1, source_image, marker)
        compose.pop('x-runtipi')
        service = compose['services']['web']
        service.pop('x-runtipi')
        service['volumes'] = [f'{data}:/ota-data']
        service['labels'] = {'io.orbis.qa.signed-adoption': 'compose' if adapter else 'single'}
        if adapter:
            adapter.original_compose(runtime, compose, work)
        compose_file = work / 'original.compose.json'
        compose_file.write_text(json.dumps(compose, sort_keys=True))
        command = runtime.DOCKER + ['compose', '--project-name', 'orbis-adoption-original', '--file', str(compose_file)]
        runtime.run(command + ['up', '-d', '--pull', 'never', '--no-build'], timeout=90)
        original = runtime.run(command + ['ps', '-q', '--no-trunc', 'web'])
        check(runtime, bool(IDENTITY.fullmatch(original)), 'original-container-required')
        evidence['originalId'] = original
        if adapter:
            adapter.seed(runtime, command, original, data, marker)
        def original_readback(running):
            return (adapter.original_readback(runtime, original, data, marker, running=running) if adapter
                    else source_readback(runtime, original, data, marker, running=running))
        original_readback(True)
        runtime.run(runtime.DOCKER + ['exec', original, 'cat', '/ota-data/marker'])
        with helper.catalogue_fixture(runtime, APP, source_image, target_image, marker,
                                      package_writer=partial(adapter.package if adapter else package, helper)) as (tree, bare, revisions):
            evidence['phase'] = 'catalogue-create'
            store, _ = runtime.http('POST', '/api/marketplace/create', cookie=cookie,
                                    body={'name': helper.STORE, 'url': helper.STORE_URL}, expect=(200, 201), timeout=90)
            check(runtime, store.get('slug') == helper.STORE and store.get('url') == helper.STORE_URL
                  and store.get('enabled') is True, 'catalogue-binding')
            source_id = discover(runtime, cookie, original, count=2) if adapter else discover(runtime, cookie, original)
            route = '/api/docker-apps/' + source_id + '/adoption/'
            evidence['phase'] = 'prepare'
            prepared, _ = runtime.http('POST', route + 'prepare', cookie=cookie,
                                        body={'appUrn': URN, 'form': FORM}, expect=(200, 201, 202), timeout=60)
            helper.one_task(runtime, cookie, prepared['requestId'], 'install', URN)
            evidence['tasks'].append({'action': 'install', 'id': prepared['requestId']})
            runtime.run(command + ['stop', '--timeout', '15'], timeout=30)
            old = original_readback(False)
            check(runtime, old['state']['ExitCode'] == 0, 'original-clean-exit-required')
            if adapter:
                adapter.prepare_stopped_source(runtime, marker)
            evidence['phase'] = 'review'
            review, _ = runtime.http('POST', route + 'review', cookie=cookie,
                                      body={'appUrn': URN, 'installId': prepared['requestId']}, expect=(200, 201), timeout=60)
            check(runtime, review.get('sourceId') == source_id and review.get('target', {}).get('urn') == URN
                  and review['target'].get('installId') == prepared['requestId']
                  and IDENTITY.fullmatch(review.get('reviewId', ''))
                  and (adapter.review_storage(review) if adapter else
                       len(review.get('storage', [])) == 1 and review['storage'][0]['sourceId'] == original
                       and review['storage'][0]['sourceType'] == 'bind'), 'review-binding')
            evidence['reviewId'] = review['reviewId']
            evidence['phase'] = 'apply'
            applied, _ = runtime.http('POST', route + 'apply', cookie=cookie,
                body={'appUrn': URN, 'installId': prepared['requestId'], 'reviewId': review['reviewId'], 'sourceWritersStopped': True},
                expect=(200, 201), timeout=180)
            check(runtime, applied == {'adopted': True, 'reviewId': review['reviewId'], 'appUrn': URN,
                                       'state': 'stopped', 'sourceRetained': True}, 'apply-result')
            original_readback(False)
            def lifecycle(method, name, body=None):
                job = action(runtime, helper, cookie, method, name, body=body)
                evidence['tasks'].append({'action': name, 'id': job})
            lifecycle('POST', 'start')
            def deployment(version, latest, image):
                identifier = (adapter.deployment(runtime, helper, cookie, version, latest, image, marker) if adapter else
                              helper.deployment(runtime, cookie, URN, version, latest, image, marker))
                owner = runtime.run(runtime.DOCKER + ['exec', identifier, 'stat', '-c', '%u:%g:%a', '/ota-data/marker'])
                check(runtime, owner == f'0:{os.getegid()}:640', 'managed-marker-ownership-changed')
                return identifier
            managed = deployment(1, 1, source_image)
            target_only(runtime, managed, extra, write=True)
            if adapter:
                adapter.target_sql(runtime, extra, write=True)
            evidence['phase'] = 'normal-catalogue-update'
            helper.publish_revision(runtime.run, tree, bare, revisions[1])
            helper.refresh_catalogue(runtime, cookie)
            check(runtime, deployment(1, 2, source_image) == managed,
                  'catalogue-refresh-mutated-runtime')
            backup_route = '/api/backups/' + quote(URN, safe='')
            before, _ = runtime.http('GET', backup_route, cookie=cookie)
            lifecycle('PATCH', 'update', {'performBackup': True})
            updated = deployment(2, 2, target_image)
            check(runtime, updated != managed, 'update-did-not-replace-container')
            after, _ = runtime.http('GET', backup_route, cookie=cookie)
            added = [row for row in after['data'] if row['id'] not in {r['id'] for r in before['data']}]
            check(runtime, after['total'] == before['total'] + 1 and len(added) == 1 and added[0]['size'] > 0,
                  'normal-update-backup-required')
            evidence['backupId'] = added[0]['id']
            target_only(runtime, updated, extra)
            if adapter:
                adapter.target_sql(runtime, extra)
            lifecycle('POST', 'restart')
            updated = deployment(2, 2, target_image)
            target_only(runtime, updated, extra)
            if adapter:
                adapter.target_sql(runtime, extra)
            original_readback(False)
            evidence['phase'] = 'manual-original-return'
            evidence['returnStep'] = 'stop-managed'
            lifecycle('POST', 'stop')
            evidence['returnStep'] = 'verify-managed-stopped'
            managed_stopped(runtime)
            if adapter:
                adapter.managed_stopped(runtime)
            evidence['returnStep'] = 'start-original'
            runtime.run(command + ['start'] if adapter else runtime.DOCKER + ['start', original],
                        code='docker-adoption-original-return-start-refused')
            evidence['returnStep'] = 'verify-original-running'
            original_readback(True)
            check(runtime, runtime.run(runtime.DOCKER + ['exec', original, 'cat', '/ota-data/marker']) == marker,
                  'original-return-readback')
            evidence['returnStep'] = 'stop-original'
            runtime.run(command + ['stop', '--timeout', '15'] if adapter else
                        runtime.DOCKER + ['stop', '--time', '15', original], timeout=30,
                        code='docker-adoption-original-return-stop-refused')
            evidence['returnStep'] = 'verify-original-stopped'
            original_readback(False)
            evidence['returnStep'] = 'reactivate-managed'
            lifecycle('POST', 'start')
            evidence['returnStep'] = 'verify-managed-reactivated'
            updated = deployment(2, 2, target_image)
            target_only(runtime, updated, extra)
            if adapter:
                adapter.target_sql(runtime, extra)
            evidence.update(passed=True, phase='complete', managedId=updated,
                            originalRetained=True, originalReturnVerified=True, catalogueUpdateVerified=True)
            if adapter:
                evidence.update(adapter.evidence())
    except runtime.Refused as error:
        error.evidence['dockerAdoptionPhase'] = evidence['phase']
        if evidence['phase'] == 'review' and error.evidence.get('dockerAdoptionRefusal') == 'original-layer-data':
            error.evidence['dockerAdoptionLayerReadback'] = layer_readback(runtime, original, adapter)
        if 'returnStep' in evidence:
            error.evidence['dockerAdoptionReturnStep'] = evidence['returnStep']
        raise
    finally:
        if adapter:
            evidence.update(adapter.retained_resources())
        save()
    return evidence
