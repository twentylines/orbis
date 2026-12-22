"""Verify first localhost recovery registration on an exact signed fresh install."""

import errno
import http.client
import json
import os
import re
import resource
import secrets
import socket
import ssl
import stat
import subprocess
import time
import traceback
from pathlib import Path
from types import SimpleNamespace

RECOVERY_RESULT_FIELDS = {
    'recovery': {'https-preparation-pending', 'https-awaits-compatible-sentinel', 'https-transport-configured',
                 'https-awaits-approval', 'https-existing-configuration'},
    'recoveryWorker': {'origin-preparation-pending', 'awaits-origin-approval', 'ingress-registered'},
    'recoveryMaintenance': {'maintenance-setup-pending', 'runtime-current', 'runtime-verified'},
}
EDGE_RECORDS = ('request.json', 'review.json', 'approval.json', 'intent.json', 'complete.json')
REGISTRATION_RECORDS = ('request.json', 'review.json', 'approval.json', 'ingress-receipt.json')
RECOVERY_ERRNOS = {errno.EACCES, errno.EINVAL, errno.EIO, errno.ELOOP, errno.EMFILE, errno.ENFILE, errno.ENOENT,
                   errno.ENOTDIR, errno.EPERM, errno.ESTALE}
RECOVERY_ENDPOINT = '/api/system/sentinel/recovery-access'
PREPARED_ACCESS = {'state': 'prepared', 'portalUrl': 'https://localhost:9443/sentinel/recovery/', 'unitState': None}


def record_kinds(directory, names):
    kinds = {}
    for name in names:
        try:
            info = (directory / name).lstat()
            if stat.S_ISREG(info.st_mode):
                kinds[name] = 'private-regular' if stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1 else 'regular'
            else:
                kinds[name] = 'other'
        except FileNotFoundError:
            kinds[name] = 'missing'
        except OSError:
            kinds[name] = 'unreadable'
    return kinds


def installer_recovery_status(log):
    """Read only known phase labels from the installer's final result."""
    try:
        with log.open('rb') as held:
            held.seek(max(0, os.fstat(held.fileno()).st_size - 128 * 1024))
            tail = held.read(128 * 1024).decode('utf-8', errors='replace')
    except OSError:
        return {}
    for line in reversed(list(re.finditer(r'^\{', tail, re.MULTILINE))):
        try:
            value, _ = json.JSONDecoder().raw_decode(tail, line.start())
        except ValueError:
            continue
        if type(value) is not dict or value.get('result') != 'orbis-installed':
            continue
        phases = {}
        for field, allowed in RECOVERY_RESULT_FIELDS.items():
            record = value.get(field)
            phase = record.get('phase') if type(record) is dict else None
            phases[field] = phase if type(phase) is str and phase in allowed else 'unavailable'
        return phases
    return {}


def retry_pending_registration(runtime, product, selection, selection_sha, root, result):
    """On the disposable runner, inspect a failed installer registration separately."""
    report = {'phase': 'host-copy', 'passed': False}
    result['localRecoveryDiagnosticRetry'] = report
    source = selection / 'scripts'
    try:
        inventory = [match[1] for path in (selection / 'host-copy-custody').iterdir()
                     if (match := re.fullmatch(r'host-copy-([a-f0-9]{64})\.json', path.name))]
        runtime.require(len(inventory) == 1, 'local-recovery-diagnostic-host-copy-refused')
        report['phase'] = 'active-transport'
        generation = product._active_edge_generation()
        edge = product.ORIGIN_EDGE_ROOT / 'operations' / generation
        report['edgeRecords'] = record_kinds(edge, EDGE_RECORDS)
        receipt = product._origin_read_file(edge / 'complete.json', 65536)
        report['phase'] = 'host-service'
        service_module = runtime.load('orbis-host-service', source)
        service = service_module.HostService(root, 'default', Path('/var/lib/orbis/snapshots'),
                                             service_module.HOST.AUTHORITY.LAYOUT.STATE_ROOT,
                                             recover_interrupted_job=False)
        report['phase'] = 'host-custody'
        with product._origin_retained_source(service, selection_sha, inventory[0]) as (custody, check):
            report['phase'] = 'origin-registration'
            transition = product.OriginTransition(product.Admission(service), product.OriginObservations(service))
            registered = transition.register_local(generation, runtime.sha(receipt), custody=custody, source_check=check)
        runtime.require(registered.get('phase') == 'ingress-registered', 'local-recovery-diagnostic-approval-pending')
        report.update(phase='complete', passed=True)
    except (OSError, ValueError, RuntimeError, AttributeError, KeyError, TypeError, subprocess.SubprocessError) as error:
        # Report code coordinates and fixed status labels only. Receipt paths can
        # include private filesystem, configuration and authentication material.
        report['sites'] = [f'{path.name}:{frame.lineno}'
                           for frame in traceback.extract_tb(error.__traceback__)
                           if (path := Path(frame.filename)).parent == source][-8:]
        if isinstance(error, OSError):
            report['osError'] = errno.errorcode[error.errno] if error.errno in RECOVERY_ERRNOS else 'other'
            if error.errno in {errno.EMFILE, errno.ENFILE}:
                report['descriptorLimit'] = resource.getrlimit(resource.RLIMIT_NOFILE)[0]


def read_registration(runtime, product, selection, selection_sha, root, namespace, result):
    drafts = namespace / product.ORIGIN_LOCAL_REVIEWS
    operation = None
    try:
        operations = list(drafts.iterdir())
        runtime.require(len(operations) == 1 and product.valid_hash(operations[0].name),
                        'local-recovery-review-count-refused')
        operation = operations[0]
        records = [product._origin_read_file(operation / name, 65536) for name in REGISTRATION_RECORDS]
    except (OSError, ValueError, RuntimeError) as error:
        if operation is not None:
            result['localRecoveryRegistrationRecords'] = record_kinds(operation, REGISTRATION_RECORDS)
        if isinstance(error, OSError):
            result['localRecoveryRegistrationError'] = (
                errno.errorcode[error.errno] if error.errno in RECOVERY_ERRNOS else 'other')
        if result['localRecoveryInstallerPhases'].get('recoveryWorker') == 'origin-preparation-pending':
            retry_pending_registration(runtime, product, selection, selection_sha, root, result)
        raise runtime.Refused('local-recovery-registration-readback-refused') from None
    return operation, records


def local_https_leaf(runtime, ca):
    context = ssl.create_default_context(cadata=ca)
    with socket.create_connection(('127.0.0.1', 9443), timeout=6) as raw:
        with context.wrap_socket(raw, server_hostname='localhost') as wire:
            certificate = wire.getpeercert(binary_form=True)
            wire.sendall(b'GET /sentinel/recovery/ HTTP/1.1\r\nHost: localhost:9443\r\nConnection: close\r\n\r\n')
            response = http.client.HTTPResponse(wire)
            try:
                response.begin()
                runtime.require(response.status == 503 and not response.getheader('Set-Cookie')
                                and not response.getheader('Location'), 'unpaired-local-recovery-http-refused')
                runtime.require(json.loads(response.read(4097)) ==
                                {'error': 'Recovery is temporarily unavailable. Try again shortly.'},
                                'unpaired-local-recovery-response-refused')
            finally:
                response.close()
    return runtime.sha(certificate)


def verify_independent_transport(runtime, generation, result):
    """Check the first approved local TLS edge without exposing a recovery login."""
    return _verify_independent_transport(runtime, generation, result, runtime.LOCAL_RECOVERY_FRESH,
                                         lambda ca: local_https_leaf(runtime, ca))


def verify_paired_transport(runtime, generation, result, probe):
    """Use the same disposable outage guard after the paired scenario validates its baseline."""
    runtime.require(os.environ.get('DRAFT_STAGED_TARGET') == 'true'
                    and result.get('draftStagedTarget') is True,
                    'local-recovery-outage-scope-refused')
    return _verify_independent_transport(runtime, generation, result, 'local-recovery-paired-install', probe)


def _outage_pids(runtime, initial):
    required = {'/runtipi', '/runtipi-db', '/runtipi-reverse-proxy'}
    optional = {'/runtipi-queue', '/orbis-sentinel-console'}
    console = '/orbis-sentinel-console'
    runtime.require(len(initial) in (3, 4, 5) and all(re.fullmatch(r'[a-f0-9]{64}', value) for value in initial),
                    'local-recovery-outage-workloads-refused')
    pids, ids = {}, {}
    for identifier in sorted(initial):
        name, pid = runtime.run(runtime.DOCKER + ['inspect', '--format', '{{.Name}} {{.State.Pid}}', identifier]).split()
        ids[name] = identifier
        pids[name] = int(pid)
    runtime.require(len(ids) == len(initial) and required <= ids.keys() <= required | optional
                    and all(pid > 1 for pid in pids.values()), 'local-recovery-outage-custody-refused')
    if console in ids:
        enrollment = runtime.load('orbis-official-paired-root-enrollment', Path(__file__).parent)
        enrollment._fixture_console(runtime, ids['/runtipi'], {ids[console]})
    return pids


def _verify_independent_transport(runtime, generation, result, case, probe):
    runtime.require(os.environ.get('GITHUB_ACTIONS') == 'true' and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
                    and os.environ.get('GITHUB_REPOSITORY') == runtime.REPO
                    and os.environ.get('DRAFT_UPGRADE_CASE') == case
                    and runtime.ROOT.is_relative_to(runtime.WORK), 'local-recovery-outage-scope-refused')
    control = ['/usr/bin/systemctl']
    edge = 'orbis-sentinel-recovery-https.socket'
    core = ('docker.socket', 'docker.service', 'orbis-host.service')
    tailscale = 'tailscaled.service'

    def online(unit):
        return runtime.run(control + ['is-active', unit], allowed=(0, 1, 3, 4)) == 'active'

    def workload_ids():
        return set(runtime.run(runtime.DOCKER + ['ps', '--no-trunc', '--format', '{{.ID}}']).splitlines())

    sentinel = ['/usr/bin/python3', '-I', '-B', '/opt/orbis-sentinel/current/bin/orbis-sentinel']

    def trust():
        facts = json.loads(runtime.run(sentinel + ['--export-recovery-https-ca', generation], timeout=30))
        return facts['caCertificatePem']

    runtime.require(all(online(unit) for unit in (*core, edge))
                    and runtime.run(runtime.DOCKER + ['info', '--format', '{{.LiveRestoreEnabled}}']) == 'false',
                    'local-recovery-outage-prerequisites-refused')
    initial = workload_ids()
    pids = _outage_pids(runtime, initial)
    before = trust()
    leaf = probe(before)
    held = ('orbis-host.service', 'docker.socket', 'docker.service') + ((tailscale,) if online(tailscale) else ())
    result['localRecoveryReadback'] = 'independent-transport'
    try:
        runtime.run(control + ['stop', *held], timeout=90)
        runtime.require(all(not online(unit) for unit in (*core, tailscale)) and online(edge)
                        and all(not Path(f'/proc/{pid}').exists() for pid in pids.values()),
                        'local-recovery-outage-stopped-service-refused')
        runtime.require(trust() == before and probe(before) == leaf,
                        'local-recovery-outage-trust-changed')
    finally:
        runtime.run(control + ['start', 'docker.socket', 'docker.service'], timeout=90)
        missing = initial - workload_ids()
        if missing:
            runtime.run(runtime.DOCKER + ['start', *sorted(missing)], timeout=90)
        if tailscale in held:
            runtime.run(control + ['start', tailscale], timeout=60)
        runtime.run(control + ['start', 'orbis-host.service'], timeout=90)
    until = time.monotonic() + 35
    while workload_ids() != initial and time.monotonic() < until:
        time.sleep(0.5)
    runtime.require(workload_ids() == initial and all(online(unit) for unit in (*held, edge))
                    and trust() == before and probe(before) == leaf,
                    'local-recovery-outage-restoration-refused')
    result['localRecoveryIndependentTransportVerified'] = True


def wait_for_restored_controller(runtime, result):
    # Docker restarts preserve the container identity, but they reset its health
    # check to starting. The systemd service may answer before that check passes.
    result['localRecoveryReadback'] = 'restored-controller'
    until = time.monotonic() + 60
    while True:
        health = runtime.run(runtime.DOCKER + ['inspect', '--format', '{{.State.Health.Status}}', 'runtipi'])
        if health == 'healthy':
            return
        runtime.require(health == 'starting' and time.monotonic() < until, 'local-recovery-restored-controller-unhealthy')
        result['localRecoveryControllerWasStarting'] = True
        time.sleep(0.5)


def verify_dashboard_recovery_access(runtime, target, result):
    result['localRecoveryReadback'] = 'dashboard-recovery-access'
    runtime.http('GET', RECOVERY_ENDPOINT, expect=(401,))
    credential = {'username': 'recovery-fixture-' + secrets.token_hex(5), 'password': secrets.token_urlsafe(32)}
    session = runtime.session('register', credential)
    try:
        runtime.build(session, target)
        access, _ = runtime.http('GET', RECOVERY_ENDPOINT, cookie=session)
        runtime.require(access == PREPARED_ACCESS, 'local-recovery-dashboard-transport-state-refused')
    finally:
        runtime.http('POST', '/api/auth/logout', cookie=session, expect=(204,))
    result['localRecoveryDashboardAccessVerified'] = True


def require_unprepared_predecessor(runtime):
    product = runtime.load('orbis-host-recovery-admission')
    runtime.require(not os.path.lexists(product.ORIGIN_EDGE_ROOT / 'active')
                    and not os.path.lexists(product.RECOVERY_CONFIG),
                    'ota-local-recovery-predecessor-already-configured')


def post_ota_diagnostics(runtime, access, operation):
    states = ('missing', 'unavailable', 'configured', 'prepared')
    state = access.get('state') if isinstance(access, dict) else None
    facts = {'dashboardState': state if state in states else 'unrecognized', 'check': 'scope'}
    if not (os.environ.get('GITHUB_ACTIONS') == 'true'
            and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
            and os.environ.get('GITHUB_REPOSITORY') == runtime.REPO
            and runtime.ROOT.is_relative_to(runtime.WORK)):
        return facts

    try:
        facts['check'] = 'installed-helper'
        upgrade = runtime.load('orbis-host-service-upgrade', runtime.HOST)
        state_dir = upgrade.STATE_DIR
        service = upgrade.SERVICE.HostService(runtime.ROOT, 'default', state_dir.parent / 'snapshots', state_dir,
                                              recover_interrupted_job=False)
        facts['check'] = 'completed-job'
        job = service.read_core_operation_record(service.job_file)
        facts['maintenanceSettled'] = job.get('maintenanceSettled') is True
        facts['overlayCleanupRequired'] = job.get('overlayCleanupRequired') is True
        runtime.require(job.get('id') == operation and job.get('state') == 'complete', 'diagnostic-job-refused')
        facts['check'] = 'idle-core'
        service.require_idle_core()
        facts['check'] = 'completed-selection'
        source, selection_sha, target = upgrade.completed_recovery_source(service, job)
        facts['check'] = 'installer-source'
        with upgrade.SETUP.hold_source_selection(source, selection_sha):
            runtime.require(upgrade.preflight(service.root, service.context, source)['digest'] == target['digest'],
                            'diagnostic-target-refused')
        facts['check'] = 'retained-copy'
        copies = source.parent / 'host-copy-custody'
        count = sum(re.fullmatch(r'host-copy-[a-f0-9]{64}\.json', entry.name) is not None for entry in copies.iterdir())
        facts['hostCopyReceiptPresent'] = count > 0
        facts['check'] = 'sentinel-capability'
        sentinel = runtime.load('orbis-sentinel-install', runtime.HOST)
        facts['activationSupported'] = sentinel.supports_local_recovery_preparation()
        facts['check'] = 'local-transport'
        product = runtime.load('orbis-host-recovery-admission', runtime.HOST)
        facts['activeEdgeExists'] = os.path.lexists(product.ORIGIN_EDGE_ROOT / 'active')
        facts['socketActive'] = runtime.run(['/usr/bin/systemctl', 'is-active',
                                             'orbis-sentinel-recovery-https.socket'],
                                            allowed=(0, 1, 3, 4)) == 'active'
        if facts['activeEdgeExists']:
            facts['transportVerified'] = product.prepared_local_transport(service) == PREPARED_ACCESS['portalUrl']
        facts['check'] = 'complete'
    except (OSError, ValueError, RuntimeError, AttributeError, KeyError, TypeError, subprocess.SubprocessError) as error:
        facts['sites'] = [f'{path.name}:{frame.lineno}' for frame in traceback.extract_tb(error.__traceback__)
                          if (path := Path(frame.filename)).parent == runtime.HOST][-8:]
        if isinstance(error, OSError):
            facts['osError'] = errno.errorcode[error.errno] if error.errno in RECOVERY_ERRNOS else 'other'
    return facts


def verify_post_ota(runtime, cookie, target, operation):
    """Observe the verified target preparing its default route without installer commands."""
    runtime.http('GET', RECOVERY_ENDPOINT, expect=(401,))
    until = time.monotonic() + 90
    while True:
        access, _ = runtime.http('GET', RECOVERY_ENDPOINT, cookie=cookie)
        if access == PREPARED_ACCESS:
            break
        if not (isinstance(access, dict) and access.get('state') in ('missing', 'unavailable')
                and access.get('portalUrl') is None and access.get('unitState') is None and time.monotonic() < until):
            raise runtime.Refused('ota-local-recovery-dashboard-transport-refused',
                                  postOtaRecoveryDiagnostics=post_ota_diagnostics(runtime, access, operation))
        time.sleep(1)

    product = runtime.load('orbis-host-recovery-admission', runtime.HOST)
    generation = product._active_edge_generation()
    sentinel = ['/usr/bin/python3', '-I', '-B', '/opt/orbis-sentinel/current/bin/orbis-sentinel']
    facts = json.loads(runtime.run(sentinel + ['--export-recovery-https-ca', generation], timeout=30))
    runtime.require(facts.get('origin') == product.LOCAL_RECOVERY_ORIGIN, 'ota-local-recovery-ca-origin-refused')
    local_https_leaf(runtime, facts['caCertificatePem'])
    terminal = runtime.check_host(target)['job']
    runtime.require(terminal['id'] == operation and terminal['state'] == 'complete',
                    'ota-local-recovery-operation-changed')


def verify(runtime, release, target, baseline, result):
    result['localRecoveryInstallerPhases'] = installer_recovery_status(runtime.WORK / 'source' / 'installer.log')
    result['localRecoveryReadback'] = 'installer-selection'
    channel = 'nightly' if '-' in target[0] else 'stable'
    selection, selection_sha = runtime.executed_launcher(release, 'source', target, channel=channel)
    launcher = runtime.load('orbis-host-upgrade-launcher')
    result['localRecoveryReadback'] = 'signed-members'
    for name, (size, digest) in release[2].items():
        body = launcher.read_file(selection / name, max(1, size))
        runtime.require((len(body), runtime.sha(body)) == (size, digest), 'local-recovery-extraction-refused')
    source = selection / 'scripts'
    product = runtime.load('orbis-host-recovery-admission', source)
    host = runtime.load('orbis-host', source)
    root = runtime.ROOT
    scope = SimpleNamespace(root=root, context='default', HOST=host)
    namespace = host.AUTHORITY.LAYOUT.namespace(root)

    result['localRecoveryReadback'] = 'installation-review'
    operation, records = read_registration(runtime, product, selection, selection_sha, root, namespace, result)
    request_body, review_body, approved_body, ingress_body = records
    request, review, approved = map(json.loads, (request_body, review_body, approved_body))
    observed = product.OriginObservations(scope)
    daemon = observed.local_daemon()
    layout = host.AUTHORITY.LAYOUT.read(root, daemon, 'default')
    runtime.require(layout is not None, 'local-recovery-installation-layout-refused')
    product._origin_request(request, operation.name, root, 'default', daemon)
    binding = {'operationId': operation.name, 'installationId': request['installationId'],
               'reviewSha256': runtime.sha(review_body)}
    runtime.require(
        request['schema'] == product.ORIGIN_LOCAL_REQUEST
        and request['origin'] == product.LOCAL_RECOVERY_ORIGIN
        and request['address'] == product.LOCAL_RECOVERY_BIND
        and review['schema'] == product.ORIGIN_REVIEW
        and review['requestSha256'] == runtime.sha(request_body)
        and review['operationId'] == operation.name
        and review['installationId'] == request['installationId']
        and review['origin'] == request['origin']
        and review['priorOriginFields'] == {'dotenv': False, 'container': False}
        and all(review[key] is None for key in ('oldOrigin', 'oldHistorySha256', 'oldAdmissionSha256', 'priorJournal'))
        and approved == {'schema': product.ORIGIN_APPROVAL, **binding, 'approvalId': product.digest(
            ['orbis.recovery-default-local-approval.v1', operation.name, binding['reviewSha256']])},
        'local-recovery-first-approval-refused',
    )
    result['localRecoveryReadback'] = 'retained-host-copy'
    with product._origin_retained_source(scope, selection_sha, review['custody']['hostCopySha256']) as (retained, check):
        runtime.require(retained == review['custody'], 'local-recovery-source-custody-refused')
        result['localRecoveryReadback'] = 'trusted-local-edge'
        edge = observed.registered_edge(request, live=True)
        ingress = json.loads(ingress_body)
        runtime.require(
            edge == review['edge']
            and ingress == {'schema': product.ORIGIN_INGRESS, **binding, 'approvalSha256': runtime.sha(approved_body),
                            'guardSha256': None, 'ingress': product.LOCAL_ORIGIN_INGRESS,
                            'evidence': product.LOCAL_ORIGIN_EVIDENCE, 'edge': edge},
            'local-recovery-ingress-receipt-refused',
        )
        main = observed.named('runtipi')
        runtime.require(main is not None and main.get('State', {}).get('Running') is True
                        and product._origin_prior_runtime(main) == review['priorMain'],
                        'local-recovery-running-controller-changed')
        check()

    result['localRecoveryReadback'] = 'installation-state'
    runtime.require(not any(os.path.lexists(path) for path in (product.RECOVERY_CONFIG, operation / 'intent.json',
                    operation / 'complete.json', namespace / product.HISTORY)),
                    'local-recovery-registration-started-worker')
    verify_independent_transport(runtime, request['edge']['generation'], result)
    wait_for_restored_controller(runtime, result)
    result['localRecoveryReadback'] = 'restored-host-identity'
    facts = {}
    result['localRecoveryHostReturnFacts'] = facts
    after = runtime.check_host(target, facts=facts)
    runtime.require(after.get('job') is None and baseline.get('job') is None, 'local-recovery-dispatched-update')
    verify_dashboard_recovery_access(runtime, target, result)
    result.update(localRecoveryReadback='complete', localRecoveryRegistrationVerified=True, localRecoveryTransportVerified=True,
                  localRecoveryLayoutVerified=True,
                  localRecoveryWorkerEnrolled=False, installedChannel=channel,
                  target=target[0], targetCommit=target[1], targetDigest=target[2])
