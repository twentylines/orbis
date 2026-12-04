"""Observe two pre-effect boundaries of the official disposable upgrade."""

from contextlib import contextmanager
from functools import partial
from json import JSONDecodeError, loads
import os
from pathlib import Path
import signal
import socket
import struct
import subprocess
from threading import Event, Thread
import time
import uuid


PREPARATION = 'source-preparation.json'
SELECTION = 'selection/installer-source-selection.json'
LAUNCHER = 'installer-source-launcher.py'
EXECUTION = 'selection/installer-source-execution.json'
CHECKED = 'source-checked.json'
TARGET = 'target-set.json'
INTENT = 'execution-intent.json'
STARTED = 'started.json'
BOUNDARIES = {
    'source-selection': ((PREPARATION, SELECTION), (EXECUTION, CHECKED, TARGET, INTENT)),
    'target-custody': ((PREPARATION, SELECTION, EXECUTION, CHECKED, TARGET, INTENT), ()),
}


def boundary_paths(launcher, directory, snapshot, journal, state, case):
    required, forbidden = BOUNDARIES[case]
    effect_paths = (snapshot, journal, directory / 'host-forward-intent.json',
                    state / 'helper-maintenance.json')
    if (not all(launcher.absent(path) for path in effect_paths)
            or not launcher.before_component_stage(directory)
            or not all(not launcher.absent(directory / name) for name in required)
            or not all(launcher.absent(directory / name) for name in forbidden)):
        return None
    return required


def read_witness(runtime, launcher, service, source, target, case, *, stopped=False, backup_policy='automatic',
                 acknowledged_start=False):
    job = service.read_private(runtime.STATE / 'job.json')
    if not job or not job.get('worker') or job.get('backupPolicy') != backup_policy:
        return None
    if job['state'] not in (('running', 'interrupted') if stopped else ('running',)):
        return None
    releases = [tuple(job[role][field] for field in ('tag', 'commit', 'digest')) for role in ('current', 'target')]
    runtime.require(releases == [source[:3], target[:3]], 'pre-effect-release-changed')
    operation = job['id']
    runtime.require(str(uuid.UUID(operation)) == operation, 'pre-effect-operation-invalid')
    snapshot = Path('/var/lib/orbis/snapshots') / f'orbis-{target[0]}-{operation}'
    runtime.require(Path(job['snapshot']) == snapshot, 'pre-effect-snapshot-invalid')
    directory = runtime.STATE / 'component-upgrades' / operation
    journal = service.UPDATE.journal_path(snapshot)
    required = boundary_paths(launcher, directory, snapshot, journal, runtime.STATE, case)
    if required is None:
        return None

    if stopped:
        bootstrap = launcher.ReconciliationBootstrap(runtime.STATE, operation, job['worker'])
        bootstrap.verify_original_claim()
        frame = bootstrap.original_frame
        runtime.require(bootstrap.verify_files() == job, 'pre-effect-job-changed')
    else:
        bootstrap = launcher.Bootstrap(runtime.STATE, operation, job['worker'])
        frame = bootstrap.verify_bootstrap(current=False)
    runtime.require(bootstrap.directory == directory, 'pre-effect-directory-invalid')
    if boundary_paths(launcher, directory, snapshot, journal, runtime.STATE, case) is None:
        return None

    data = {name: launcher.read_file(directory / name) for name in required}
    preparation = launcher.decoded(data[PREPARATION])
    selection = launcher.decoded(data[SELECTION])
    request = bootstrap.reference['requestSha256']
    if acknowledged_start:
        if launcher.absent(directory / STARTED):
            return None
        data[STARTED] = launcher.read_file(directory / STARTED, 16384)
        runtime.require(launcher.decoded(data[STARTED]) == {
            'schema': 'orbis.host-upgrade-started.v1', 'requestSha256': request, 'unitSha256': frame['unitSha256'],
        }, 'pre-effect-worker-start-acknowledgment-invalid')
    runtime.require(launcher.decoded(launcher.read_file(directory / 'claim.json', 16384)) == {
        'schema': 'orbis.host-upgrade-claim.v1', 'requestSha256': request, **frame,
    }, 'pre-effect-worker-claim-invalid')
    runtime.require(
        preparation['schema'] == 'orbis.component-upgrade-source.v1'
        and preparation['operationId'] == operation and preparation['requestSha256'] == request
        and preparation['core'] == job['target'] and preparation['channel'] == bootstrap.channel
        and preparation['selectionSha256'] == runtime.sha(data[SELECTION])
        and selection['schema'] == 'orbis.installer-source-selection.v1'
        and selection['mode'] == 'release' and selection['channel'] == bootstrap.channel
        and (selection['installer']['tag'], selection['installer']['commit']) == target[:2],
        'pre-effect-source-selection-invalid',
    )
    if case == 'target-custody':
        execution_sha = runtime.sha(data[EXECUTION])
        target_set = launcher.decoded(data[TARGET])
        execution = launcher.decoded(data[EXECUTION])
        runtime.require(
            execution['schema'] == 'orbis.installer-source-execution.v1'
            and execution['selectionSha256'] == preparation['selectionSha256']
            and execution['launcherSha256'] == selection['proofs'][LAUNCHER]['sha256']
            and execution['channel'] == bootstrap.channel
            and launcher.decoded(data[CHECKED]) == {**preparation, 'executionSha256': execution_sha}
            and target_set['schema'] == 'orbis.component-upgrade-target.v1'
            and target_set['core'] == job['target']
            and target_set['sourceSelectionSha256'] == preparation['selectionSha256']
            and target_set['sourceExecutionSha256'] == execution_sha
            and launcher.decoded(data[INTENT]) == {
                'schema': 'orbis.host-upgrade-execution.v1', 'requestSha256': request, **frame,
            },
            'pre-effect-target-custody-invalid',
        )
    if boundary_paths(launcher, directory, snapshot, journal, runtime.STATE, case) is None:
        return None
    return operation, frame, {name: runtime.sha(body) for name, body in data.items()}


@contextmanager
def interrupt(runtime, source, target, case, result, *, backup_policy='automatic', acknowledged_start=False):
    launcher = runtime.load('orbis-host-upgrade-launcher')
    service = runtime.load('orbis-host-service')
    stop = Event()
    missed = (FileNotFoundError, ProcessLookupError, JSONDecodeError, launcher.UpgradeSourceError,
              subprocess.SubprocessError)

    def observe():
        try:
            while not stop.wait(0.025):
                try:
                    candidate = read_witness(runtime, launcher, service, source, target, case,
                                             backup_policy=backup_policy, acknowledged_start=acknowledged_start)
                    if candidate is None:
                        continue
                    operation, frame, records = candidate
                    pid = os.pidfd_open(frame['pid'])
                    try:
                        exact = read_witness(runtime, launcher, service, source, target, case,
                                             backup_policy=backup_policy, acknowledged_start=acknowledged_start)
                        if exact != candidate or stop.is_set():
                            continue
                        runtime.fence(f'{case}-interruption-intent', target)
                        signal.pidfd_send_signal(pid, signal.SIGKILL)
                        result['preEffectInterruption'] = {
                            'case': case, 'operation': operation, 'records': records, 'sent': True,
                        }
                        return
                    finally:
                        os.close(pid)
                except missed:
                    continue
        except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
            result['preEffectObserverRefused'] = True
            result['preEffectObserverRefusalKind'] = type(error).__name__

    observer = Thread(target=observe, name=f'disposable-{case}-interruption')
    observer.start()
    try:
        yield
    finally:
        stop.set()
        observer.join()


def installed_generation(runtime, source, *, signed_files=None):
    runtime.check_host(source)
    setup = runtime.load('orbis-host-service-setup', runtime.HOST)
    copy = setup.actual_copy(setup.INSTALL_DIR, setup.UNIT_FILE)
    if signed_files is not None:
        expected = {name: signed_files[f'scripts/{name}'][1] for name in setup.SCRIPTS}
        runtime.require(copy == {'inventory': expected, 'unitSha256': signed_files['packaging/systemd/orbis-host.service'][1]},
                        'pre-effect-installed-host-source-unverified')
    generations = []
    for unit in ('orbis-host.service', 'orbis-sentinel.service'):
        invocation = runtime.run(['/usr/bin/systemctl', 'show', '--property=InvocationID', '--value', unit])
        runtime.require(len(invocation) == 32 and all(digit in '0123456789abcdef' for digit in invocation)
                        and int(invocation, 16) != 0, 'pre-effect-installed-invocation-invalid')
        generations.append(invocation)
    return copy, generations


def read_settling_status(runtime, result, *, expected_pid, timeout=10):
    """Measure the single authenticated Status response against the UI budget."""
    path = runtime.load('orbis-host-service-setup').SOCKET_FILE
    started = time.monotonic()
    deadline = started + timeout
    maximum = 64 * 1024
    stage = 'connect'
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        def set_remaining():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError()
            connection.settimeout(remaining)

        try:
            set_remaining()
            connection.connect(str(path))
            stage = 'peer'
            pid, uid, _ = struct.unpack('3i', connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
            runtime.require(pid == expected_pid and uid == 0, 'installed-status-host-peer-refused')
            stage = 'request'
            set_remaining()
            connection.sendall(b'GET /v1/status HTTP/1.0\r\nHost: localhost\r\n\r\n')
            stage = 'response'
            received = bytearray()
            while len(received) <= maximum:
                set_remaining()
                part = connection.recv(min(8192, maximum + 1 - len(received)))
                if not part:
                    break
                received.extend(part)
        except OSError as error:
            result['installedStatusTransport'] = {
                'stage': stage, 'outcome': 'timeout' if isinstance(error, TimeoutError) else 'unavailable',
            }
            raise runtime.Refused('installed-status-transport-refused') from None
        finally:
            elapsed = time.monotonic() - started
            result['installedStatusElapsedMs'] = round(elapsed * 1000)
    header, separator, body = received.partition(b'\r\n\r\n')
    runtime.require(len(received) <= maximum and separator and header.startswith(b'HTTP/1.0 200 '),
                    'installed-status-response-refused')
    status = loads(body)
    runtime.require(type(status) is dict, 'installed-status-response-invalid')
    result['installedStatusWithinUiBudget'] = elapsed < 3.5
    return status


def verify_installed_status(runtime, source, target, result, credential, identity, original, proxy,
                            generation, signed_files, *, operation):
    """One installed Status read must start recovery of the still-running accepted job."""
    fault = result['preEffectInterruption']
    runtime.require(fault['sent'] is True and fault['operation'] == operation, 'pre-effect-status-operation-refused')
    launcher = runtime.load('orbis-host-upgrade-launcher', runtime.HOST)
    service = runtime.load('orbis-host-service', runtime.HOST)
    job_path = runtime.STATE / 'job.json'
    job = service.read_private(job_path)
    runtime.require(job is not None and job['id'] == operation and job['state'] == 'running',
                    'pre-effect-status-job-already-observed')
    runtime.require(job['channelState']['channel'] == 'nightly' and job['returnToStable'] is False,
                    'pre-effect-status-nightly-review-refused')
    original_worker = launcher.ReconciliationBootstrap(runtime.STATE, operation, job['worker'])
    original_worker.verify_original_claim()
    deadline = time.monotonic() + 15
    while True:
        try:
            original_worker.supervision.observe_quiescence(
                launcher.Files(), runtime.STATE, operation, original_worker.original_frame)
            break
        except original_worker.supervision.UpgradeSupervisionError:
            runtime.require(time.monotonic() < deadline, 'pre-effect-status-worker-not-quiescent')
            time.sleep(0.25)

    directory = original_worker.directory
    unit = original_worker.supervision.UNITS / original_worker.supervision.reconciliation_unit_name(operation)
    snapshot = Path(job['snapshot'])
    journal = service.UPDATE.journal_path(snapshot)

    def unchanged_boundary():
        runtime.require(launcher.absent(unit)
                        and not any(path.name.startswith('reconciliation-') for path in directory.iterdir())
                        and boundary_paths(launcher, directory, snapshot, journal, runtime.STATE, fault['case']) is not None
                        and {name: runtime.sha(launcher.read_file(directory / name))
                             for name in fault['records']} == fault['records'],
                        'pre-effect-status-boundary-changed')

    witness = read_witness(runtime, launcher, service, source, target, fault['case'],
                           stopped=True, backup_policy='none', acknowledged_start=True)
    runtime.require(witness == (operation, original_worker.original_frame, fault['records'])
                    and service.read_private(job_path) == job, 'pre-effect-status-running-witness-refused')
    unchanged_boundary()
    status = runtime.check_host(source, status_reader=partial(read_settling_status, runtime, result))
    observed = status.get('job') or {}
    runtime.require(observed.get('id') == operation and status.get('workerExitObservationAccepted') is True
                    and observed.get('state') in ('running', 'interrupted', 'recovering', 'failed'),
                    'pre-effect-installed-status-observation-refused')
    result['firstStatusTriggeredAcceptedJob'] = True
    runtime.require(result['installedStatusWithinUiBudget'] is True, 'installed-status-ui-budget-exceeded')
    started = time.monotonic()
    while True:
        terminal = service.read_private(job_path)
        runtime.require(terminal is not None and terminal['id'] == operation
                        and terminal.get('state') in ('running', 'interrupted', 'failed')
                        and all(terminal[key] == job[key] for key in ('current', 'target', 'worker', 'snapshot', 'channelState')),
                        'pre-effect-installed-status-job-changed')
        ready = terminal.get('state') == 'failed' and terminal.get('maintenanceSettled') is True
        runtime.require(observed['state'] != 'failed' or ready, 'pre-effect-installed-status-premature-terminal')
        if ready:
            break
        runtime.require(time.monotonic() - started < 75, 'pre-effect-installed-status-settlement-timeout')
        time.sleep(0.1)
    result['installedStatusSettlementWaitMs'] = round((time.monotonic() - started) * 1000)
    runtime.require(terminal.get('preEffectAborted') is True and terminal['message'] ==
                        'The update stopped before component installation. The original release is intact.'
                    and terminal.get('componentReceiptSha256') is None and terminal.get('finishedAt') is not None
                    and terminal.get('overlayCleanupRequired') is not True,
                    'pre-effect-installed-status-terminal-refused')
    unchanged_boundary()
    runtime.require(installed_generation(runtime, source, signed_files=signed_files) == generation,
                    'pre-effect-installed-generation-changed')
    cookie = runtime.session('login', credential)
    try:
        runtime.build(cookie, source)
        runtime.require(runtime.app_data(identity) == original, 'pre-effect-data-marker-changed')
        runtime.require(runtime.run(runtime.DOCKER + [
            'inspect', '--format', '{{.Id}} {{.State.StartedAt}} {{.State.Running}}', 'runtipi-reverse-proxy',
        ]) == proxy, 'pre-effect-proxy-restarted')
    finally:
        runtime.http('POST', '/api/auth/logout', cookie=cookie, expect=(204,))
    result.update(phase='installed-pre-effect-status-complete', markerChecks=2, appAndProxyUninterrupted=True,
                  originalReleaseVerified=True, originalHostAndSentinelInvocationVerified=True,
                  componentEffectsAbsent=True, preEffectTerminalVerified=True, installedHostSourceVerified=True,
                  reconciliationDispatchAbsent=True)


def verify(runtime, source, target, result, credential, identity, original, proxy, generation):
    fault = result['preEffectInterruption']
    launcher = runtime.load('orbis-host-upgrade-launcher')
    service = runtime.load('orbis-host-service')

    def verify_original_boundary(job):
        witness = read_witness(runtime, launcher, service, source, target, fault['case'], stopped=True)
        runtime.require(witness and witness[0] == job['id'] and witness[2] == fault['records'],
                        'pre-effect-window-closed-before-interruption')

    job, current, directory = runtime.reconcile_interruption(
        source, target, fault, 'failed', before_dispatch=verify_original_boundary)
    runtime.require(current['message'] ==
                    'The update stopped before component installation. The original release is intact.'
                    and current.get('componentReceiptSha256') is None
                    and current.get('finishedAt') is not None, 'pre-effect-terminal-invalid')
    snapshot = Path(job['snapshot'])
    runtime.require(boundary_paths(launcher, directory, snapshot, service.UPDATE.journal_path(snapshot),
                                   runtime.STATE, fault['case']) is not None, 'pre-effect-component-change')
    runtime.require(installed_generation(runtime, source) == generation, 'pre-effect-installed-generation-changed')
    status = runtime.check_host(source)
    runtime.require(status['job']['id'] == fault['operation'] and status['job']['state'] == 'failed',
                    'pre-effect-host-terminal-invalid')
    cookie = runtime.session('login', credential)
    try:
        runtime.build(cookie, source)
        runtime.require(runtime.app_data(identity) == original, 'pre-effect-data-marker-changed')
        runtime.require(runtime.run(runtime.DOCKER + [
            'inspect', '--format', '{{.Id}} {{.State.StartedAt}} {{.State.Running}}', 'runtipi-reverse-proxy',
        ]) == proxy, 'pre-effect-proxy-restarted')
    finally:
        runtime.http('POST', '/api/auth/logout', cookie=cookie, expect=(204,))
    result.update(phase='pre-effect-recovery-complete', markerChecks=2, appAndProxyUninterrupted=True,
                  originalReleaseVerified=True, originalHostAndSentinelInvocationVerified=True,
                  componentEffectsAbsent=True, preEffectTerminalVerified=True)
