#!/usr/bin/env python3
"""Read-only source preflight. Hosted OCI scans and signed rehearsals remain mandatory."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
gate = runpy.run_path(str(ROOT / '.github/scripts/orbis-ota-release-gate.py'))
load = gate['load_script']
privacy = load('release-artifact-privacy')


def run(*command, **kwargs):
    return subprocess.check_output(command, stderr=subprocess.PIPE, timeout=90, **kwargs)


def changed_files(base):
    ref = run('git', 'rev-parse', '--verify', '--end-of-options', base + '^{commit}').decode().strip()
    names = run('git', 'diff', '--name-only', '-z', '--no-renames', '--diff-filter=ACMRT', ref, '--')
    names += run('git', 'ls-files', '-z', '--others', '--exclude-standard')
    budget = privacy.Budget()
    for i, raw in enumerate(sorted(set(names.split(b'\0')) - {b''})):
        name = raw.decode()
        path = Path(name)
        if privacy.private_path(name.removeprefix('.github/')) or path.is_symlink() or not path.is_file():
            raise ValueError('Unsafe source input')
        with path.open('rb') as file:
            privacy.scan_body(file, f'source{i}', budget, 0)


def sentinel():
    pin = load('orbis-host-upgrade-target').sentinel_identity(Path('scripts/orbis-sentinel-install.py').read_bytes())['release']
    reader = load('orbis-release-check')
    repo = 'twentylines/orbis-sentinel'
    version = pin['version']
    name = f'orbis-sentinel-{version}.tar.gz'
    url = f'https://github.com/{repo}/releases/download/v{version}/{name}'
    archive, _ = reader.read_url(url, 72 * 1024 * 1024)
    if hashlib.sha256(archive).hexdigest() != pin['sha256']:
        raise ValueError('Sentinel digest differs')
    bundle, _ = reader.read_url(url + '.sigstore.json', 4 * 1024 * 1024)
    with tempfile.TemporaryDirectory() as work:
        package, proof = Path(work) / name, Path(work) / 'bundle.json'
        package.write_bytes(archive)
        proof.write_bytes(bundle)
        run('gh', 'attestation', 'verify', str(package), '--bundle', str(proof), '--repo', repo,
            '--signer-workflow', repo + '/.github/workflows/package.yml', '--source-digest', pin['sourceCommit'],
            '--signer-digest', pin['sourceCommit'], '--source-ref', 'refs/heads/main', '--deny-self-hosted-runners',
            '--cert-oidc-issuer', 'https://token.actions.githubusercontent.com',
            '--predicate-type', 'https://slsa.dev/provenance/v1', env=reader.PLAN.POLICY.verifier_environment(work))


def image_tools():
    compose = Path('packages/backend/scripts/build-compose.sh')
    trivy = Path('.github/scripts/orbis-image-security.sh')
    for file in (compose, trivy):
        run('bash', '-n', str(file))
    pins = re.findall(r'expected=([a-f0-9]{64})', compose.read_text())
    scanners = re.findall(r'trivy_archive_sha=([a-f0-9]{64})', trivy.read_text())
    if (len(pins) != 2 or set(pins) != privacy.PUBLIC_BUILD_PATHS['usr/local/bin/docker-compose']
            or len(set(scanners)) != 2 or 'trivy_version=0.77.0\n' not in trivy.read_text()):
        raise ValueError('Image security pins differ')


def main():
    os.chdir(ROOT)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--tag', required=True)
    parser.add_argument('--base', default='origin/main')
    args = parser.parse_args()
    checks = {
        'release notes': lambda: load('orbis-release-metadata').release_metadata(args.tag, Path('releases', args.tag + '.md')),
        'source privacy': lambda: changed_files(args.base),
        'Sentinel toolkit': lambda: run(sys.executable, '-B', '.github/scripts/orbis-sentinel-toolkit-preflight.py'),
        'Sentinel signature': sentinel,
        'Compose and Trivy pins': image_tools,
        'paired recovery': lambda: run(sys.executable, '-B', '-m', 'unittest', 'discover', '-s',
                                       'packages/backend/scripts', '-p', 'test_paired_local_recovery.py'),
        'release gates': lambda: run(sys.executable, '-B', '-m', 'unittest', 'test_orbis_ota_release_gate',
                                     'test_release_artifact_privacy', 'test_orbis_official_draft_publisher', cwd='scripts'),
    }
    failed = False
    with ThreadPoolExecutor(max_workers=len(checks)) as pool:
        for name, job in [(name, pool.submit(check)) for name, check in checks.items()]:
            try:
                job.result()
            except Exception as error:
                # Never echo source bytes, paths, subprocess output, or credentials.
                print(f'FAIL  {name} ({type(error).__name__})', file=sys.stderr)
                failed = True
            else:
                print(f'PASS  {name}')
    return int(failed)


if __name__ == '__main__':
    sys.exit(main())
