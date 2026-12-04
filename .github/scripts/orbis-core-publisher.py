#!/usr/bin/env python3
"""Verify a Core release attestation before publishing the exact reviewed files."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile

REPOSITORY = 'twentylines/orbis'
REPOSITORY_ID, OWNER_ID = '1419897175', '46835486'
WORKFLOW = REPOSITORY + '/.github/workflows/release.yml'
REF = 'refs/heads/main'
ISSUER = 'https://token.actions.githubusercontent.com'
PREDICATE = 'https://slsa.dev/provenance/v1'
PREFIX = 'https://github.com/' + REPOSITORY
ASSET_NAMES = {'install-orbis.py', 'orbis-installer-manifest.json', 'orbis-installer.tar.gz'}
MANIFESTS = {'release-manifest.json', 'qualified-release-manifest.json'}
COMMIT = re.compile(r'[a-f0-9]{40}')
RUN_ID = re.compile(r'[1-9][0-9]{0,17}')


def identity(details):
    return (details.st_dev, details.st_ino, details.st_mode, details.st_size, details.st_uid,
            details.st_nlink, details.st_ctime_ns, details.st_mtime_ns)


def subjects(directory):
    names = set(os.listdir(directory))
    if names - MANIFESTS != ASSET_NAMES or len(names & MANIFESTS) != 1:
        raise ValueError('Unexpected Core release asset set.')
    values = {}
    for name in sorted(names):
        file = directory / name
        with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
            before = os.fstat(stream.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or not 0 < before.st_size <= 128 * 1024 * 1024:
                raise ValueError('Invalid release asset.')
            digest = hashlib.sha256()
            while block := stream.read(1024 * 1024):
                digest.update(block)
            if identity(os.fstat(stream.fileno())) != identity(before) or identity(file.lstat()) != identity(before):
                raise ValueError('Release asset changed during verification.')
            values[name] = {'sha256': digest.hexdigest()}
    return values


def verify_claims(records, expected, commit, run, attempt, *, now, maximum_age):
    if not isinstance(records, list) or len(records) != 1:
        raise ValueError('Expected one verified Core release attestation.')
    verified = records[0]['verificationResult']
    certificate = verified['signature']['certificate']
    workflow_uri = 'https://github.com/' + WORKFLOW + '@' + REF
    required = {
        'issuer': ISSUER, 'sourceRepositoryURI': PREFIX, 'sourceRepositoryIdentifier': REPOSITORY_ID,
        'sourceRepositoryOwnerIdentifier': OWNER_ID, 'sourceRepositoryDigest': commit, 'sourceRepositoryRef': REF,
        'buildSignerURI': workflow_uri, 'buildConfigURI': workflow_uri, 'buildSignerDigest': commit,
        'buildConfigDigest': commit, 'runnerEnvironment': 'github-hosted', 'buildTrigger': 'workflow_dispatch',
        'runInvocationURI': f'{PREFIX}/actions/runs/{run}/attempts/{attempt}',
    }
    if any(certificate.get(key) != value for key, value in required.items()):
        raise ValueError('Attestation does not match the fixed Core publisher.')
    statement = verified['statement']
    if statement['_type'] != 'https://in-toto.io/Statement/v1' or statement['predicateType'] != PREDICATE:
        raise ValueError('Unexpected Core attestation statement.')
    signed = statement['subject']
    if len(signed) != len(expected) or {item['name']: item['digest'] for item in signed} != expected:
        raise ValueError('Attestation does not cover the exact Core release assets.')
    times = [datetime.fromisoformat(item['timestamp'].replace('Z', '+00:00')) for item in verified['verifiedTimestamps']
             if item.get('type') == 'Tlog']
    if not any(stamped.tzinfo is not None and -120 <= (now - stamped).total_seconds() <= maximum_age for stamped in times):
        raise ValueError('Attestation timestamp is outside the approved publishing window.')



def verified_attestations(manifest, commit, work, *, bundle=None):
    gh = shutil.which('gh')
    if gh is None:
        raise ValueError('GitHub attestation verifier is unavailable.')
    with tempfile.TemporaryDirectory(dir=work) as temporary, tempfile.TemporaryFile(dir=temporary) as output:
        environment = {
            'PATH': os.defpath, 'TMPDIR': temporary, 'XDG_CACHE_HOME': temporary, 'GH_CONFIG_DIR': temporary,
            'XDG_CONFIG_HOME': temporary, 'GH_HOST': 'github.com', 'GH_PROMPT_DISABLED': '1',
            'GH_NO_UPDATE_NOTIFIER': '1', 'GH_NO_EXTENSION_UPDATE_NOTIFIER': '1',
        }
        source = ['--bundle', str(bundle)] if bundle is not None else ['--limit', '10']
        if bundle is None:
            environment['GH_TOKEN'] = os.environ['GH_TOKEN']
        command = [gh, 'attestation', 'verify', str(manifest), *source, '--repo', REPOSITORY,
                   '--signer-workflow', WORKFLOW, '--source-digest', commit, '--signer-digest', commit,
                   '--source-ref', REF, '--cert-oidc-issuer', ISSUER, '--predicate-type', PREDICATE,
                   '--deny-self-hosted-runners', '--format', 'json']
        subprocess.run(command, env=environment, cwd=work, stdout=output, stderr=subprocess.DEVNULL,
                       stdin=subprocess.DEVNULL, check=True, timeout=60)
        output.seek(0)
        result = output.read(2 * 1024 * 1024 + 1)
        if len(result) > 2 * 1024 * 1024:
            raise ValueError('Verification output exceeded its limit.')
        return json.loads(result)


def verify_published(manifest, expected, commit, run, publication):
    started = datetime.fromisoformat(publication['run_started_at'].replace('Z', '+00:00'))
    finished = datetime.fromisoformat(publication['updated_at'].replace('Z', '+00:00'))
    attempt = str(publication['run_attempt'])
    if (not COMMIT.fullmatch(commit) or not RUN_ID.fullmatch(run) or not RUN_ID.fullmatch(attempt)
            or started.tzinfo is None or finished.tzinfo is None or finished < started):
        raise ValueError('Invalid publisher completion window.')
    records = verified_attestations(manifest, commit, manifest.parent)
    if not isinstance(records, list) or not 1 <= len(records) <= 10:
        raise ValueError('Expected a bounded set of verified Core release attestations.')
    for record in records:
        try:
            verify_claims([record], expected, commit, run, attempt, now=finished,
                          maximum_age=(finished - started).total_seconds() + 120)
        except (KeyError, TypeError, ValueError):
            continue
        return
    raise ValueError('No valid attestation covers the qualified Core publisher and assets.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--assets', type=Path, required=True)
    parser.add_argument('--bundle', type=Path, required=True)
    parser.add_argument('--commit', required=True)
    parser.add_argument('--run', required=True)
    parser.add_argument('--attempt', required=True)
    args = parser.parse_args()
    try:
        if not COMMIT.fullmatch(args.commit) or not RUN_ID.fullmatch(args.run) or not RUN_ID.fullmatch(args.attempt):
            raise ValueError('Invalid publisher identity.')
        work = Path(os.environ['RELEASE_DIR']).resolve(strict=True)
        assets = args.assets.resolve(strict=True)
        bundle = args.bundle.resolve(strict=True)
        if (assets.parent != work or not bundle.is_relative_to(work / 'tmp') or args.bundle.is_symlink()
                or not 0 < bundle.stat().st_size <= 4 * 1024 * 1024):
            raise ValueError('Attestation files must stay within the release workspace.')
        files = subjects(assets)
        manifest, = files.keys() & MANIFESTS
        records = verified_attestations(assets / manifest, args.commit, work / 'tmp', bundle=bundle)
        verify_claims(records, files, args.commit, args.run, args.attempt,
                      now=datetime.now(timezone.utc), maximum_age=1800)
        if subjects(assets) != files:
            raise ValueError('Reviewed Core release assets changed.')
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
        parser.exit(1, 'Core release publisher verification failed.\n')
    print('Publisher verified for all four Core release assets.')


if __name__ == '__main__':
    main()
