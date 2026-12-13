"""Exercise partial stock permission preparation and recovery on a hosted fixture."""

import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import sys


FAULT_EXIT = 86
SCHEMA = 'orbis.stock-fresh-interruption.v1'
FILES = ('.env', 'VERSION', 'docker-compose.yml', 'state/settings.json',
         'user-config/tipi-compose.yml', 'user-config/tipi.env')
EXPECTED_GUIDED = 'orbis.component-upgrade-source-check.v1'


def data_snapshot(root):
    return {
        'files': {name: hashlib.sha256((root / name).read_bytes()).hexdigest() if (root / name).is_file() else None
                  for name in FILES},
        'modes': {name: stat.S_IMODE((root / name).stat().st_mode) if (root / name).exists() else None
                  for name in (*FILES, 'state', 'user-config')},
        'owner': root.stat().st_uid,
    }


def verify_extraction(runtime, target, release, workdir, channel):
    launcher, _, inventory = release
    launched = runtime.run(
        [sys.executable, '-I', '-B', str(launcher), '--work-dir', str(workdir / 'custody'),
         '--channel', channel, '--yes', '--no-animation', '--no-color',
         *(['--accept-nightly'] if channel == 'nightly' else []), '--verify-upgrade-source'],
        timeout=180, code='stock-rollback-source-launch-refused',
    )
    try:
        result = json.loads(launched.splitlines()[-1])
    except (IndexError, ValueError):
        raise runtime.Refused('stock-rollback-source-proof-refused') from None
    reader = runtime.load('orbis-host-upgrade-launcher')
    fingerprint = result.get('selectionSha256') if isinstance(result, dict) else None
    runtime.require(isinstance(fingerprint, str) and re.fullmatch(r'[0-9a-f]{64}', fingerprint),
                    'stock-rollback-source-proof-refused')
    custody = workdir / 'custody'
    with reader.directory(custody) as descriptor:
        entries = os.listdir(descriptor)
    runtime.require(len(entries) == 1, 'stock-rollback-extraction-refused')
    root = custody / entries[0]
    if root.name == f'release-{fingerprint}':
        with reader.directory(root) as descriptor:
            runtime.require(os.listdir(descriptor) == ['selection'], 'stock-rollback-extraction-refused')
        root = root / 'selection'
    else:
        runtime.require(re.fullmatch(re.escape(target[0]) + r'-[a-z0-9_]{8}', root.name),
                        'stock-rollback-extraction-refused')
    selection = reader.read_file(root / 'installer-source-selection.json', 16384)
    execution = reader.read_file(root / 'installer-source-execution.json', 16384)
    manifest = reader.read_file(root / 'release-manifest.json', 16384)
    core = reader.decoded(manifest)
    runtime.require(
        result == {'schema': EXPECTED_GUIDED, 'selectionSha256': runtime.sha(selection),
                   'executionSha256': runtime.sha(execution), 'coreSha256': runtime.sha(manifest), 'core': core}
        and (core['tag'], core['commit'], core['digest']) == target[:3],
        'stock-rollback-source-proof-refused',
    )
    for name, (size, digest) in inventory.items():
        current = reader.read_file(root / name, max(size, 1), private=False)
        runtime.require((len(current), runtime.sha(current)) == (size, digest), 'stock-rollback-extracted-source-refused')
    return root


def private_output(path, value):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    with os.fdopen(descriptor, 'wb') as stream:
        stream.write(value)
        stream.flush()
        os.fsync(stream.fileno())
    directory = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def audit_interrupt(root, executor, journal, marker, *, namespace):
    wanted = (root / 'VERSION').stat()
    env = root / '.env'
    root_binding = hashlib.sha256(json.dumps({'root': str(root)}, separators=(',', ':')).encode()).hexdigest()

    def hook(event, args):
        if event != 'os.chmod':
            return
        descriptor, mode, _ = args
        if type(descriptor) is not int or mode != 0o644:
            return
        current = os.fstat(descriptor)
        if (current.st_dev, current.st_ino) != (wanted.st_dev, wanted.st_ino):
            return
        record = json.loads(journal.read_bytes())
        permit = record['ownershipPermit']
        identifier = permit['operationId']
        if re.fullmatch(r'[a-f0-9]{64}', identifier) is None or record.get('stage') != 'checkpointed':
            raise ValueError('stock-rollback-fault-transaction-refused')
        prefix = f'.orbis-fresh-ownership-{root_binding}-{identifier}'
        path = namespace / (prefix + '.stock-mode-intent.json')
        phase = json.loads(path.read_bytes())
        if (phase['operationId'] != identifier or phase['admissionBinding'] != permit['admissionBinding']
                or phase['transactionId'] != record['id'] or phase['name'] != 'stock-mode-intent'
                or stat.S_IMODE(env.stat().st_mode) != 0o600 or stat.S_IMODE(current.st_mode) != 0o664
                or (namespace / (prefix + '.stock-mode-prepared.json')).exists()):
            raise ValueError('stock-rollback-fault-boundary-refused')
        evidence = {'schema': SCHEMA, 'operation': identifier, 'transaction': record['id'],
                    'intentSha256': hashlib.sha256(path.read_bytes()).hexdigest(),
                    'executorSha256': hashlib.sha256(executor.read_bytes()).hexdigest()}
        private_output(marker, (json.dumps(evidence, sort_keys=True) + '\n').encode())
        os._exit(FAULT_EXIT)

    sys.addaudithook(hook)


def fault_main():
    if (sys.platform != 'linux' or os.geteuid() != 0 or len(sys.argv) != 7):
        return 1
    executor, root, journal, review, marker = map(Path, sys.argv[2:])
    if (root != Path('/opt/orbis-official-upgrade-fixture-stock-data/server')
            or executor.name != 'orbis-install-replace.py'
            or marker.parent != Path('/opt/orbis-official-upgrade-fixture/stock-recovery')
            or not executor.is_relative_to(marker.parent / 'custody')
            or (journal, review, marker) != tuple(marker.parent / name for name in
                                                  ('transaction.json', 'review.json', 'interrupt.json'))
            or any(path != path.resolve() for path in (root, executor, journal, review, marker))):
        return 1
    namespace = Path('/var/lib/orbis/state/installations') / hashlib.sha256(os.fsencode(str(root))).hexdigest()
    audit_interrupt(root, executor, journal, marker, namespace=namespace)
    sys.argv = [str(executor), 'apply', str(root), '--docker-context', 'default', '--journal', str(journal),
                '--review', str(review), '--mode', 'fresh', '--confirm-root', str(root), '--host-writers-stopped']
    runpy.run_path(str(executor), run_name='__main__')
    return 1


def exercise(runtime, target, release):
    workdir = runtime.WORK / 'stock-recovery'
    workdir.mkdir(mode=0o700)
    channel = 'nightly' if '-' in target[0] else 'stable'
    extracted = verify_extraction(runtime, target, release, workdir, channel)
    executor = extracted / 'scripts' / 'orbis-install-replace.py'
    journal, review, marker = (workdir / name for name in ('transaction.json', 'review.json', 'interrupt.json'))
    command = [sys.executable, '-I', '-B', str(executor)]
    scope = [str(runtime.ROOT), '--docker-context', 'default', '--journal', str(journal)]
    review_log = workdir / 'review.stderr'
    with review_log.open('xb') as log:
        checked = subprocess.run(
            [*command, 'review', *scope, '--mode', 'fresh', '--backup-scope', 'full',
             '--manifest', str(extracted / 'release-manifest.json'), '--backup', str(workdir / 'backup')],
            env=runtime.ENV, cwd=runtime.WORK, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=log, check=False, timeout=240,
        )
    if checked.returncode:
        _, evidence = runtime.installer_failure(review_log, release[1])
        raise runtime.Refused('stock-rollback-review-refused', installerExitCode=checked.returncode, **evidence)
    runtime.require(len(checked.stdout) <= 2 * 1024 * 1024, 'stock-rollback-review-too-large')
    private_output(review, checked.stdout)
    with (workdir / 'interrupted.log').open('xb') as log:
        stopped = subprocess.run(
            [sys.executable, '-I', '-B', str(Path(__file__)), 'interrupt', str(executor), str(runtime.ROOT),
             str(journal), str(review), str(marker)], env=runtime.ENV, cwd=runtime.WORK,
            stdin=subprocess.DEVNULL, stdout=log, stderr=log, check=False, timeout=360,
        )
    runtime.require(stopped.returncode == FAULT_EXIT and marker.is_file(), 'stock-rollback-fault-not-reached')
    evidence = json.loads(marker.read_bytes())
    before = json.loads(journal.read_bytes())
    runtime.require(evidence.get('schema') == SCHEMA and evidence.get('transaction') == before.get('id')
                    and evidence.get('operation') == before.get('ownershipPermit', {}).get('operationId')
                    and stat.S_IMODE((runtime.ROOT / '.env').stat().st_mode) == 0o600
                    and stat.S_IMODE((runtime.ROOT / 'VERSION').stat().st_mode) == 0o664,
                    'stock-rollback-partial-transition-unverified')
    recovered = json.loads(runtime.run([*command, 'recover', *scope, '--confirm-root', str(runtime.ROOT),
                                        '--host-writers-stopped'], timeout=480, code='stock-rollback-recover-refused'))
    after = json.loads(journal.read_bytes())
    runtime.require(recovered.get('result') == 'original-runtipi-recovered' and recovered.get('journal') == str(journal)
                    and after.get('stage') == 'rolled-back' and after.get('id') == before.get('id'),
                    'stock-rollback-terminal-unverified')
    return evidence


if __name__ == '__main__':
    sys.exit(fault_main() if len(sys.argv) > 1 and sys.argv[1] == 'interrupt' else 1)
